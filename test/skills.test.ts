import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../src/db.js";
import { ClaudeCodeEngine } from "../src/engine/claude-code.js";
import { statePath } from "../src/state.js";
import {
  deleteSkill,
  findSkill,
  listSkills,
  normalizeSkillUrl,
  parseSkillMarkdown,
  saveSkill,
  seedBundledSkills,
  skillsCatalogText,
  skillsDir,
  toggleSkill,
} from "../src/skills-store.js";

beforeEach(() => {
  db().prepare("delete from skills").run();
  rmSync(statePath("skills.seeded"), { force: true });
  rmSync(skillsDir(), { recursive: true, force: true });
});

describe("skills store and importer", () => {
  it("parses frontmatter and normalizes GitHub blob URLs while blocking private hosts", () => {
    const parsed = parseSkillMarkdown(
      `---\nname: UI UX Pro Max\ndescription: >-\n  Design system intelligence\n  with contrast checks.\n---\n\n# Body\n`,
    );
    expect(parsed.name).toBe("ui-ux-pro-max");
    expect(parsed.description).toBe("Design system intelligence with contrast checks.");

    expect(normalizeSkillUrl("https://github.com/nextlevelbuilder/ui-ux-pro-max-skill/blob/main/.claude/skills/ui-ux-pro-max/SKILL.md")).toBe(
      "https://raw.githubusercontent.com/nextlevelbuilder/ui-ux-pro-max-skill/main/.claude/skills/ui-ux-pro-max/SKILL.md",
    );
    expect(() => normalizeSkillUrl("http://github.com/a/b/blob/main/SKILL.md")).toThrow(/https/);
    expect(() => normalizeSkillUrl("https://127.0.0.1/SKILL.md")).toThrow(/private/i);
    expect(() => normalizeSkillUrl("https://localhost:4318/SKILL.md")).toThrow(/private/i);
    expect(() => normalizeSkillUrl("https://169.254.169.254/latest")).toThrow(/private/i);
  });

  it("syncs only enabled skills to /state/skills and scopes prompt catalog by repo", () => {
    saveSkill({
      name: "ui-polish",
      description: "Polish UI and motion",
      content: "# UI Polish",
      enabled: false,
      scope: "shop_web_app",
      sourceUrl: "",
    });
    expect(existsSync(join(skillsDir(), "ui-polish", "SKILL.md"))).toBe(false);
    expect(skillsCatalogText(["shop_web_app"])).toBe("");

    toggleSkill("ui-polish", true);
    const file = join(skillsDir(), "ui-polish", "SKILL.md");
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("# UI Polish");
    expect(skillsCatalogText(["shop_web_app"])).toContain("ui-polish");
    expect(skillsCatalogText(["shop-core"])).toBe("");

    deleteSkill("ui-polish");
    expect(existsSync(file)).toBe(false);
  });

  it("seeds bundled global skills once with build-and-review primary enabled and upgrades legacy seeded markers", () => {
    const seeded = seedBundledSkills(resolve("skills"));
    expect(seeded).toBe(6);
    const all = listSkills();
    const byName = new Map(all.map((s) => [s.name, s.enabled]));
    expect(byName.get("build-and-review")).toBe(true);
    expect(byName.get("diagnosing-bugs")).toBe(true);
    expect(byName.get("resolving-merge-conflicts")).toBe(true);
    expect(byName.get("codebase-design")).toBe(true);
    expect(byName.get("code-review")).toBe(false);
    expect(byName.get("research")).toBe(false);

    const catalog = skillsCatalogText(["shop-core"]);
    expect(catalog).toContain("build-and-review");
    expect(catalog).toContain("PRIMARY PLAYBOOK");
    expect(catalog.indexOf("build-and-review")).toBeLessThan(catalog.indexOf("codebase-design"));

    expect(existsSync(join(skillsDir(), "build-and-review", "SKILL.md"))).toBe(true);
    expect(existsSync(join(skillsDir(), "diagnosing-bugs", "SKILL.md"))).toBe(true);
    expect(existsSync(join(skillsDir(), "research", "SKILL.md"))).toBe(false);

    deleteSkill("research");
    expect(seedBundledSkills(resolve("skills"))).toBe(0);
    expect(listSkills().some((s) => s.name === "research")).toBe(false);

    db().prepare("delete from skills where name = 'build-and-review'").run();
    writeFileSync(statePath("skills.seeded"), "2026-12-05T16:51:00.000Z\n");
    expect(seedBundledSkills(resolve("skills"))).toBe(1);
    expect(listSkills().some((s) => s.name === "build-and-review" && s.enabled)).toBe(true);
    expect(listSkills().some((s) => s.name === "research")).toBe(false);
  });

  it("passes --add-dir for active skills in ClaudeCodeEngine args", () => {
    const engine = new ClaudeCodeEngine({ model: null, fallbackModel: null, allowedTools: [], bare: "never" });
    const args = engine.args(
      { cwd: "/tmp", outDir: "/tmp/out", repoInstructions: "", guidelines: "g", prompt: "p", budgetUsd: 1, timeoutMs: 1000, stallMs: 1000 },
      false,
      null,
      "/state/skills",
    );
    const addDirs = args.flatMap((a, i) => (a === "--add-dir" ? [args[i + 1]] : []));
    expect(addDirs).toEqual(["/tmp/out", "/state/skills"]);
  });

  describe("reseeding bundled skills from changed files", () => {
    let bundled = "";

    const writeBundled = (body: string) => {
      mkdirSync(join(bundled, "demo-skill"), { recursive: true });
      writeFileSync(join(bundled, "demo-skill", "SKILL.md"), `---\nname: demo-skill\ndescription: Demo\n---\n\n${body}\n`);
    };

    const seedHash = () => (db().prepare("select seed_hash from skills where name = 'demo-skill'").get() as { seed_hash: string }).seed_hash;

    const keptEvents = () =>
      db().prepare("select data from events where event = 'skill_seed_kept_dashboard_edit' and data like '%demo-skill%'").all().length;

    beforeEach(() => {
      bundled = mkdtempSync(join(tmpdir(), "foreman-bundled-"));
      db().prepare("delete from events where event like 'skill_%'").run();
      db().prepare("delete from seen where key like 'skill-seed-kept:%'").run();
    });

    it("updates a row nobody edited when the bundled file changes", () => {
      writeBundled("# Version one");
      expect(seedBundledSkills(bundled)).toBe(1);
      const firstHash = seedHash();
      expect(firstHash).not.toBe("");

      writeBundled("# Version two");
      expect(seedBundledSkills(bundled)).toBe(0);
      expect(findSkill("demo-skill")?.content).toContain("Version two");
      expect(seedHash()).not.toBe(firstHash);
      expect(keptEvents()).toBe(0);
    });

    it("keeps a dashboard edit and logs an event naming the skill", () => {
      writeBundled("# Version one");
      seedBundledSkills(bundled);
      const firstHash = seedHash();
      saveSkill({ name: "demo-skill", description: "Mine", content: "# My own version", enabled: true, scope: "global", sourceUrl: "" });

      writeBundled("# Version two");
      seedBundledSkills(bundled);
      seedBundledSkills(bundled);
      expect(findSkill("demo-skill")?.content).toBe("# My own version");
      expect(seedHash()).toBe(firstHash);
      expect(keptEvents()).toBe(1);
    });

    it("stores the hash for a legacy row equal to the file and keeps a legacy row that differs", () => {
      writeBundled("# Version one");
      seedBundledSkills(bundled);
      db().prepare("update skills set seed_hash = '' where name = 'demo-skill'").run();

      seedBundledSkills(bundled);
      expect(seedHash()).not.toBe("");

      writeBundled("# Version two");
      db().prepare("update skills set seed_hash = '', content = '# Edited long ago' where name = 'demo-skill'").run();
      seedBundledSkills(bundled);
      seedBundledSkills(bundled);
      expect(findSkill("demo-skill")?.content).toBe("# Edited long ago");
      expect(seedHash()).toBe("");
      expect(keptEvents()).toBe(1);
    });
  });
});
