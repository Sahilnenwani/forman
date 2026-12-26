import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { errorMessage, log } from "./log.js";

const WRAPPERS = join(dirname(fileURLToPath(import.meta.url)), "tool-wrappers");

const TOOLS = [
  { entry: "typescript/bin/tsc", original: "typescript/bin/foreman-tsc", wrapper: "tsc.cjs" },
  { entry: "vitest/vitest.mjs", original: "vitest/foreman-vitest.mjs", wrapper: "vitest.mjs" },
  { entry: "jest/bin/jest.js", original: "jest/bin/foreman-jest.js", wrapper: "jest.cjs" },
];

const { takeTurn } = createRequire(import.meta.url)("./tool-wrappers/heavy.cjs") as {
  takeTurn: (waitMs?: number, address?: string | null) => Promise<() => void>;
};

export { takeTurn };

function sameContent(a: string, b: string): boolean {
  return readFileSync(a).equals(readFileSync(b));
}

function replaceFile(from: string, to: string): void {
  const fresh = `${to}.foreman-new`;
  rmSync(fresh, { force: true });
  copyFileSync(from, fresh);
  chmodSync(fresh, 0o755);
  renameSync(fresh, to);
}

function wrapTool(nodeModules: string, tool: (typeof TOOLS)[number]): void {
  const entry = join(nodeModules, tool.entry);
  const original = join(nodeModules, tool.original);
  const wrapper = join(WRAPPERS, tool.wrapper);
  if (!existsSync(entry)) return;
  if (existsSync(original) && sameContent(entry, wrapper)) return;
  if (!readFileSync(entry, "utf8").includes("foreman-")) {
    rmSync(original, { force: true });
    linkSync(entry, original);
  }
  replaceFile(wrapper, entry);
}

export function wrapHeavyTools(nodeModules: string): void {
  try {
    mkdirSync(join(nodeModules, ".foreman"), { recursive: true });
    replaceFile(join(WRAPPERS, "heavy.cjs"), join(nodeModules, ".foreman", "heavy.cjs"));
    for (const tool of TOOLS) wrapTool(nodeModules, tool);
  } catch (err) {
    log("deps.wrap_failed", { nodeModules, error: errorMessage(err) });
  }
}
