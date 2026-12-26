const HOW_TO_TEST = /^#{2,3}\s*How to test\s*$/i;
const NEXT_HEADING = /^#{1,3}\s/;
const LIST_ITEM = /^\s*(?:\d+[.)]|[-*])\s+(.*)$/;

function sectionLines(body: string): string[] {
  const lines = body.split(/\r?\n/);
  const start = lines.findIndex((l) => HOW_TO_TEST.test(l.trim()));
  if (start < 0) return [];
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => NEXT_HEADING.test(l));
  return end < 0 ? rest : rest.slice(0, end);
}

export function howToTestSteps(body: string): string[] {
  return sectionLines(body)
    .map((l) => LIST_ITEM.exec(l)?.[1]?.trim() ?? "")
    .filter((l) => l.length > 0);
}

function lowerFirst(text: string): string {
  return text.replace(/^[A-Z](?=[a-z])/, (c) => c.toLowerCase());
}

function testLines(steps: string[], prUrls: string[]): string[] {
  if (steps.length === 0) return [`To test, follow the PR: ${prUrls.join(" ")}`];
  if (steps.length === 1) return [`To test, ${lowerFirst(steps[0]!)}`];
  return ["To test:", ...steps.map((s, i) => `${i + 1}. ${s}`)];
}

export function qaComment(baseBranch: string, steps: string[], prUrls: string[], forQa = true): string {
  const unique = [...new Set(steps)];
  const opening = `Fixed and merged to ${baseBranch}${forQa ? ", ready for QA" : ""}.`;
  return [opening, "", ...testLines(unique, prUrls)].join("\n");
}
