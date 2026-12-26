export const NODE_LOCKFILES = ["yarn.lock", "pnpm-lock.yaml", "package-lock.json", "npm-shrinkwrap.json", "bun.lock", "bun.lockb"];

const OTHER_LOCKFILES = [
  "poetry.lock",
  "uv.lock",
  "pdm.lock",
  "Pipfile.lock",
  "Cargo.lock",
  "Gemfile.lock",
  "composer.lock",
  "go.sum",
  "mix.lock",
  "pubspec.lock",
  "Podfile.lock",
  "packages.lock.json",
  "gradle.lockfile",
];

const ALL = new Set([...NODE_LOCKFILES, ...OTHER_LOCKFILES]);

export function isLockfile(path: string): boolean {
  return ALL.has(path.split("/").pop() ?? "");
}
