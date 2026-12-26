import { describe, expect, it } from "vitest";
import { parseAddedLines, parseRawChanges, runGates, testCount, type AddedLine, type FileChange } from "../src/gates.js";

const FAKE_TOKEN = `ghp_${"a1B2c3D4e5".repeat(4)}`;

function input(files: FileChange[], added: AddedLine[], before: Record<string, string> = {}, after: Record<string, string> = {}) {
  return { files, added, before: async (p: string) => before[p] ?? null, after: async (p: string) => after[p] ?? null };
}

function line(file: string, text: string, n = 1): AddedLine {
  return { file, line: n, text };
}

const mod = (path: string): FileChange => ({ status: "M", path, oldPath: null });

describe("gate parsing", () => {
  it("reads renames, links and submodules from the raw change list", () => {
    const raw = [
      ":100644 100644 aaa bbb M", "src/a.ts",
      ":100644 100644 aaa bbb R095", "test/old.test.ts", "test/new.test.ts",
      ":100644 000000 aaa 000 D", "b.py",
      ":000000 120000 000 bbb A", "notes",
      ":160000 160000 aaa bbb M", "vendor/lib",
      "",
    ].join("\0");
    expect(parseRawChanges(raw)).toEqual([
      { status: "M", path: "src/a.ts", oldPath: null },
      { status: "R", path: "test/new.test.ts", oldPath: "test/old.test.ts" },
      { status: "D", path: "b.py", oldPath: null },
      { status: "A", path: "notes", oldPath: null, kind: "link" },
      { status: "M", path: "vendor/lib", oldPath: null, kind: "submodule" },
    ]);
  });

  it("numbers added lines by their place in the new file", () => {
    const patch = ["diff --git a/x.ts b/x.ts", "--- a/x.ts", "+++ b/x.ts", "@@ -3,0 +4,2 @@", "+one", "+two", "@@ -9 +11 @@", "-old", "+new", "diff --git a/y.ts b/y.ts", "--- a/y.ts", "+++ /dev/null", "@@ -1 +0,0 @@", "-gone"].join("\n");
    expect(parseAddedLines(patch)).toEqual([line("x.ts", "one", 4), line("x.ts", "two", 5), line("x.ts", "new", 11)]);
  });

  it("drops the tab git adds after a path with spaces", () => {
    const patch = ["+++ b/test/my file.test.ts\t", "@@ -0,0 +1 @@", "+it.skip('x', () => {});"].join("\n");
    expect(parseAddedLines(patch)).toEqual([line("test/my file.test.ts", "it.skip('x', () => {});", 1)]);
  });

  it("counts test cases in js and python", () => {
    expect(testCount("it('a', () => {});\ntest.each([1])('b', () => {});\nconst fit = 1;")).toBe(2);
    expect(testCount("expect(/a/.test(x));\nrunner.it('a');\nit('b', () => {});")).toBe(1);
    expect(testCount("def test_a():\n    pass\nasync def test_b():\n    pass\ndef helper():\n")).toBe(2);
  });

  it("counts test cases in other languages", () => {
    expect(testCount("#[test]\nfn a() {}\n#[tokio::test]\nasync fn b() {}\nfn c() {}")).toBe(2);
    expect(testCount("  @Test\n  void a() {}\n  @ParameterizedTest\n  void b() {}")).toBe(2);
    expect(testCount("  [Fact]\n  public void A() {}\n  [Theory]\n  public void B() {}")).toBe(2);
    expect(testCount("  it 'works' do\n  end\n  test \"saves\" do\n  end")).toBe(2);
    expect(testCount("  public function testSaves() {}\n  private function helper() {}")).toBe(1);
  });
});

describe("gates", () => {
  it("sends skips, onlys and lint switches back to the agent", async () => {
    const found = await runGates(input([mod("src/a.test.ts"), mod("src/a.ts")], [line("src/a.test.ts", "  it.skip('x', () => {});"), line("src/a.test.ts", "  describe.only('y', () => {});", 2), line("src/a.ts", "// eslint-disable-next-line no-console", 3), line("src/a.py", "x = 1  # noqa", 4)]));
    expect(found.fix).toHaveLength(4);
    expect(found.fix[0]).toContain("src/a.test.ts:1");
    expect(found.flag).toEqual([]);
  });

  it("leaves skip-like words in app code and old lines alone", async () => {
    const found = await runGates(input([mod("src/list.ts"), mod("tests/test_model.py")], [line("src/list.ts", "items.skip(2); describe.only = true;"), line("tests/test_model.py", "    model.fit(x, y)", 2)]));
    expect(found).toEqual({ fix: [], flag: [] });
  });

  it("names the file and rule of a secret but never its text", async () => {
    const found = await runGates(input([mod("src/env.ts")], [line("src/env.ts", `const token = "${FAKE_TOKEN}"; // eslint-disable-line`, 7)]));
    expect(found.fix).toHaveLength(1);
    expect(found.fix[0]).toContain("src/env.ts:7");
    expect(found.fix[0]).toContain("github-token");
    expect(found.fix[0]).not.toContain(FAKE_TOKEN);
  });

  it("flags deleted tests and fewer test cases, not renamed ones", async () => {
    const files: FileChange[] = [
      { status: "D", path: "test/gone.test.ts", oldPath: null },
      mod("test/a.test.ts"),
      { status: "R", path: "test/new.test.ts", oldPath: "test/old.test.ts" },
    ];
    const before = { "test/a.test.ts": "it('a', f);\nit('b', f);", "test/old.test.ts": "it('a', f);" };
    const after = { "test/a.test.ts": "it('a', f);", "test/new.test.ts": "it('a', f);" };
    const found = await runGates(input(files, [], before, after));
    expect(found.flag).toEqual(["test/gone.test.ts is a test file and was deleted.", "test/a.test.ts has 1 test cases, it had 2."]);
  });

  it("flags check configs and package script changes", async () => {
    const files = [mod("tsconfig.json"), mod("apps/web/eslint.config.mjs"), mod("package.json"), mod("vite.config.ts")];
    const before = { "package.json": JSON.stringify({ scripts: { test: "vitest run" } }) };
    const after = { "package.json": JSON.stringify({ scripts: { test: "vitest run --passWithNoTests" } }) };
    const found = await runGates(input(files, [], before, after));
    expect(found.flag).toEqual(["tsconfig.json sets how code is checked and was changed.", "apps/web/eslint.config.mjs sets how code is checked and was changed.", "package.json changes its scripts."]);
  });

  it("flags a new package only when no lockfile changed next to it", async () => {
    const before = { "package.json": JSON.stringify({ dependencies: { zod: "3" } }) };
    const after = { "package.json": JSON.stringify({ dependencies: { zod: "3", "left-padd": "1" } }) };
    const bare = await runGates(input([mod("package.json")], [], before, after));
    expect(bare.flag[0]).toContain("adds left-padd but no lockfile changed");
    const locked = await runGates(input([mod("package.json"), mod("yarn.lock")], [], before, after));
    expect(locked.flag).toEqual([]);
  });

  it("flags a dropped test in Java, Ruby and Rust", async () => {
    const files = [mod("src/test/java/OrderTest.java"), mod("spec/order_spec.rb"), mod("src/order.rs"), mod("src/Latest.java")];
    const before = {
      "src/test/java/OrderTest.java": "@Test\nvoid a() {}\n@Test\nvoid b() {}",
      "spec/order_spec.rb": "it 'a' do\nend\nit 'b' do\nend",
      "src/order.rs": "#[test]\nfn a() {}",
      "src/Latest.java": "@Test\nvoid a() {}",
    };
    const after = { "src/test/java/OrderTest.java": "@Test\nvoid a() {}", "spec/order_spec.rb": "it 'a' do\nend", "src/order.rs": "", "src/Latest.java": "" };
    const found = await runGates(input(files, [], before, after));
    expect(found.flag).toEqual([
      "src/test/java/OrderTest.java has 1 test cases, it had 2.",
      "spec/order_spec.rb has 1 test cases, it had 2.",
      "src/order.rs has 0 test cases, it had 1.",
    ]);
  });

  it("flags looser checks in pyproject.toml but not a new dependency", async () => {
    const base = '[project]\ndependencies = ["fastapi"]\n\n[tool.ruff]\nselect = ["E", "F"]\n';
    const file = [mod("pyproject.toml")];
    const dependency = await runGates(input(file, [], { "pyproject.toml": base }, { "pyproject.toml": base.replace('"fastapi"', '"fastapi", "httpx"') }));
    const looser = await runGates(input(file, [], { "pyproject.toml": base }, { "pyproject.toml": base.replace('"E", "F"', '"E"') }));
    expect(dependency.flag).toEqual([]);
    expect(looser.flag).toEqual(["pyproject.toml sets how code is checked and was changed."]);
  });
});
