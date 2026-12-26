import { describe, expect, it } from "vitest";
import { howToTestSteps, qaComment } from "../src/qa-handoff.js";

const PR = "https://github.com/Acme-Inc/shop_web_app/pull/1";

describe("howToTestSteps", () => {
  it("reads the numbered steps under How to test and stops at the next heading", () => {
    const body = "## What\n1. Not a step\n\n## How to test\n1. Open the card. Expect: it opens.\n2) Click Save. Expect: saved.\n\n## Tests\n1. vitest";
    expect(howToTestSteps(body)).toEqual(["Open the card. Expect: it opens.", "Click Save. Expect: saved."]);
  });

  it("returns nothing when the PR has no How to test section", () => {
    expect(howToTestSteps("## What\nBackend only")).toEqual([]);
  });
});

describe("qaComment", () => {
  it("writes one sentence for a single step", () => {
    expect(qaComment("dev", ["Open the card. Expect: it opens."], [PR])).toBe("Fixed and merged to dev, ready for QA.\n\nTo test, open the card. Expect: it opens.");
  });

  it("numbers several steps and drops duplicates from multi-PR tickets", () => {
    expect(qaComment("dev", ["Open A.", "Open B.", "Open A."], [PR])).toBe("Fixed and merged to dev, ready for QA.\n\nTo test:\n1. Open A.\n2. Open B.");
  });

  it("points to the PR when there are no steps", () => {
    expect(qaComment("dev", [], [PR])).toBe(`Fixed and merged to dev, ready for QA.\n\nTo test, follow the PR: ${PR}`);
  });

  it("keeps an acronym at the start of a single step", () => {
    expect(qaComment("dev", ["BP field shows 120/80."], [PR])).toBe("Fixed and merged to dev, ready for QA.\n\nTo test, BP field shows 120/80.");
  });
});
