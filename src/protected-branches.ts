import type { Rules } from "./config.js";

const ALWAYS_PROTECTED = ["main", "master", "dev", "develop", "trunk"];

export function protectedBranches(rules: Pick<Rules, "guardrails" | "pr">): string[] {
  return [...new Set([...ALWAYS_PROTECTED, ...rules.guardrails.protectedBranches, rules.pr.baseBranch])];
}

export function isAlwaysProtected(branch: string): boolean {
  return ALWAYS_PROTECTED.includes(branch);
}
