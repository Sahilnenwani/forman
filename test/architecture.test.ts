import { beforeEach, describe, expect, it } from "vitest";
import {
  adoptedSuggestionsText,
  getRepoArchitecture,
  getRepoDiagramSvg,
  listRepoArchitectures,
  parseSuggestionsJson,
  sanitizeSvg,
  saveRepoArchitecture,
  setSuggestionStatus,
} from "../src/architecture-store.js";
import { db } from "../src/db.js";
import { mapPrompt } from "../src/prompts.js";

beforeEach(() => {
  db().prepare("delete from repo_architectures").run();
  db().prepare("delete from repo_arch_suggestions").run();
});

describe("repo architecture store", () => {
  it("sanitizes SVG diagrams by stripping scripts, event handlers, and external links, and rejects secrets", () => {
    const dirty = `<svg viewBox="0 0 100 100" onclick="alert(1)"><script>evil()</script><foreignObject><b>x</b></foreignObject><a href="https://evil.test"><rect width="50" height="50"/></a></svg>`;
    const clean = sanitizeSvg(dirty);
    expect(clean).toContain("<svg");
    expect(clean).toContain("<rect");
    expect(clean).not.toContain("<script");
    expect(clean).not.toContain("onclick");
    expect(clean).not.toContain("foreignObject");
    expect(clean).not.toContain("evil.test");

    const secretSvg = `<svg><text>ghp_${"a1B2c3D4e5".repeat(4)}</text></svg>`;
    expect(() => sanitizeSvg(secretSvg)).toThrow(/secret/i);
  });

  it("saves multi-part repo architecture in SQLite, increments version, and preserves adopted/dismissed suggestions across refreshes", () => {
    const first = saveRepoArchitecture({
      repo: "shop-core",
      github: "Acme-Inc/shop-core",
      sha: "aaaa1111bbbb2222",
      base: "dev",
      overview: "# ShopCore\nBackend API.",
      architectureMd: "## Filesystem\n- src/controllers\n- src/services",
      databaseMd: "## Database\nPostgres via Prisma.",
      patternsMd: "## Patterns\nKeep functions under 40 lines; prefer early returns.",
      diagramSvg: `<svg viewBox="0 0 200 100"><rect width="100" height="50"/></svg>`,
      areas: { "api.md": "REST endpoints." },
      suggestions: parseSuggestionsJson(
        JSON.stringify([
          {
            category: "complexity",
            severity: "high",
            title: "Split long order handler",
            currentState: "src/orders.ts:handle is 180 lines.",
            recommendation: "Extract validation and persistence helpers.",
            files: ["src/orders.ts"],
          },
          {
            category: "naming",
            severity: "low",
            title: "Standardize service suffix",
            currentState: "Mixed Repo/Service naming.",
            recommendation: "Use *Service consistently.",
            files: ["src/users.ts"],
          },
        ]),
      ),
    });

    expect(first.version).toBe(1);
    expect(first.hasDiagram).toBe(true);
    expect(first.suggestions).toHaveLength(2);
    expect(adoptedSuggestionsText("shop-core")).toBe("");

    const high = first.suggestions.find((s) => s.category === "complexity")!;
    const low = first.suggestions.find((s) => s.category === "naming")!;
    setSuggestionStatus(high.id, "accepted");
    setSuggestionStatus(low.id, "dismissed");
    expect(adoptedSuggestionsText("shop-core")).toContain("Split long order handler");
    expect(adoptedSuggestionsText("shop-core")).not.toContain("Standardize service suffix");

    const refreshed = saveRepoArchitecture({
      repo: "shop-core",
      github: "Acme-Inc/shop-core",
      sha: "cccc3333dddd4444",
      base: "dev",
      overview: "# ShopCore v2",
      patternsMd: "## Patterns v2",
      suggestions: [
        {
          category: "complexity",
          severity: "high",
          title: "Split long order handler",
          currentState: "Still long.",
          recommendation: "Extract helpers.",
          files: ["src/orders.ts"],
        },
        {
          category: "conditions",
          severity: "medium",
          title: "Flatten nested ternaries",
          currentState: "3-deep ternary in auth.ts.",
          recommendation: "Use if/else early returns.",
          files: ["src/auth.ts"],
        },
      ],
    });

    expect(refreshed.version).toBe(2);
    expect(getRepoDiagramSvg("shop-core")).toContain("<rect");
    const byTitle = new Map(refreshed.suggestions.map((s) => [s.title, s.status]));
    expect(byTitle.get("Split long order handler")).toBe("accepted");
    expect(byTitle.get("Standardize service suffix")).toBe("dismissed");
    expect(byTitle.get("Flatten nested ternaries")).toBe("open");

    const summaries = listRepoArchitectures();
    expect(summaries[0]).toMatchObject({ repo: "shop-core", version: 2, hasDiagram: true, openSuggestions: 1, acceptedSuggestions: 1 });
    expect(getRepoArchitecture("shop-core")?.areas).toEqual({});
  });

  it("prompts the mapper for overview, diagram.json, database, patterns, and suggestions", () => {
    const prompt = mapPrompt("Acme-Inc/shop-core", "/tmp/draft", null);
    expect(prompt).toContain("README.md");
    expect(prompt).toContain("architecture.md");
    expect(prompt).toContain("diagram.json");
    expect(prompt).toContain("database.md");
    expect(prompt).toContain("patterns.md");
    expect(prompt).toContain("suggestions.json");
  });
});
