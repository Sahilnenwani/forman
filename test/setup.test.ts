import { describe, expect, it } from "vitest";
import { answer, needsSetup, QUESTIONS } from "../src/setup-questions.js";
import type { Rules } from "../src/config.js";

const q = (key: string) => QUESTIONS.find((x) => x.key === key)!;
const catalog = { statuses: ["Todo", "In Progress"], labels: ["foreman", "Bug"] };

describe("setup answers", () => {
  it("parses lists and checks names against Linear, ignoring case", () => {
    expect(answer(q("statuses"), "todo, In Progress", catalog)).toEqual({ value: ["todo", "In Progress"] });
    expect(answer(q("requiredLabels"), "foreman, nope", catalog)).toEqual({ error: "not a Linear label: nope" });
  });

  it("accepts none for label lists but not for statuses", () => {
    expect(answer(q("skipLabels"), "none", catalog)).toEqual({ value: [] });
    expect(answer(q("statuses"), "none", catalog)).toEqual({ error: "give at least one status" });
  });

  it("skips the name check when Linear is not reachable", () => {
    expect(answer(q("requiredLabels"), "anything", null)).toEqual({ value: ["anything"] });
  });

  it("parses assignee, estimate, yes/no and counts", () => {
    expect(answer(q("assignee"), "anyone", null)).toEqual({ value: null });
    expect(answer(q("assignee"), "bob", null)).toEqual({ error: 'enter "me", an email, or "anyone"' });
    expect(answer(q("maxEstimate"), "any", null)).toEqual({ value: null });
    expect(answer(q("maxEstimate"), "2", null)).toEqual({ value: 2 });
    expect(answer(q("allowNoEstimate"), "Y", null)).toEqual({ value: true });
    expect(answer(q("requireDescription"), "maybe", null)).toEqual({ error: "answer yes or no" });
    expect(answer(q("maxTicketsPerRun"), "0", null)).toEqual({ error: "enter a whole number of 1 or more" });
  });

  it("asks for setup only on live runs before the rules are confirmed", () => {
    const rules = { confirmed: false } as Rules;
    expect(needsSetup(rules, false)).toBe(true);
    expect(needsSetup(rules, true)).toBe(false);
    expect(needsSetup({ confirmed: true } as Rules, false)).toBe(false);
  });
});
