import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { basename, sep } from "node:path";

export class UnsafePathError extends Error {
  constructor(path: string, reason: string) {
    super(`refused to read ${basename(path)}: ${reason}`);
    this.name = "UnsafePathError";
  }
}

function realFileIn(root: string, path: string): string {
  if (lstatSync(root).isSymbolicLink()) throw new UnsafePathError(path, "its folder was replaced by a link");
  const real = realpathSync(path);
  if (!real.startsWith(realpathSync(root) + sep)) throw new UnsafePathError(path, "it points outside its own folder");
  return real;
}

export function openInside(root: string, path: string): number {
  const real = realFileIn(root, path);
  const fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  if (fstatSync(fd).isFile()) return fd;
  closeSync(fd);
  throw new UnsafePathError(path, "it is not a regular file");
}

export function readInside(root: string, path: string): Buffer {
  const fd = openInside(root, path);
  try {
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}
