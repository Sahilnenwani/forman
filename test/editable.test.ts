import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { editableDir, rulesPath, seedEditable } from "../src/editable.js";

const NAMES = { guidelinesFile: "guidelines.md", repoGuidelinesDir: "guidelines" };

function shippedFolder(): string {
  const dir = mkdtempSync(join(tmpdir(), "tw-shipped-"));
  writeFileSync(join(dir, "worker.rules.yml"), "shipped rules");
  writeFileSync(join(dir, "guidelines.md"), "shipped global");
  mkdirSync(join(dir, "guidelines"));
  writeFileSync(join(dir, "guidelines", "shop-core.md"), "shipped repo");
  return dir;
}

afterEach(() => {
  delete process.env.FOREMAN_CONFIG;
});

describe("editable files", () => {
  it("copies the shipped files into the editable folder once and keeps later edits", () => {
    const shipped = shippedFolder();
    process.env.FOREMAN_CONFIG = join(mkdtempSync(join(tmpdir(), "tw-config-")), "config");
    seedEditable(NAMES, shipped);
    expect(readFileSync(rulesPath(), "utf8")).toBe("shipped rules");
    expect(readFileSync(join(editableDir(), "guidelines.md"), "utf8")).toBe("shipped global");
    expect(readFileSync(join(editableDir(), "guidelines", "shop-core.md"), "utf8")).toBe("shipped repo");
    writeFileSync(rulesPath(), "saved from the dashboard");
    writeFileSync(join(shipped, "worker.rules.yml"), "newer shipped rules");
    seedEditable(NAMES, shipped);
    expect(readFileSync(rulesPath(), "utf8")).toBe("saved from the dashboard");
  });

  it("copies nothing when the editable folder is the shipped one", () => {
    const shipped = shippedFolder();
    process.env.FOREMAN_CONFIG = shipped;
    seedEditable(NAMES, shipped);
    expect(rulesPath()).toBe(join(shipped, "worker.rules.yml"));
    expect(readFileSync(rulesPath(), "utf8")).toBe("shipped rules");
  });

  it("defaults to the folder the worker runs in", () => {
    expect(editableDir()).toBe(process.cwd());
    expect(rulesPath()).toBe(join(process.cwd(), "worker.rules.yml"));
  });
});
