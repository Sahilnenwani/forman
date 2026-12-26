import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { db } from "../db.js";

const REBUILD_AT_LEAST_EVERY_MS = 15_000;

export interface LiveReply {
  body: string;
  etag: string;
}

export interface LiveSource {
  value: unknown;
  ignoring: unknown;
}

interface Kept extends LiveReply {
  marker: string;
}

export function fileMark(path: string): string {
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat) return "none";
  return `${stat.ino}-${stat.mtimeMs}-${stat.size}`;
}

function dbMark(): string {
  const other = db().prepare("pragma data_version").get() as { data_version: number };
  const own = db().prepare("select total_changes() as n").get() as { n: number };
  return `${other.data_version}-${own.n}`;
}

function etagOf(value: unknown): string {
  return `"${createHash("sha1").update(JSON.stringify(value)).digest("base64url")}"`;
}

export class LiveJson {
  private readonly kept = new Map<string, Kept>();

  clear(): void {
    this.kept.clear();
  }

  read(name: string, files: string[], memory: string, build: () => LiveSource, now = Date.now()): LiveReply {
    const marker = [Math.floor(now / REBUILD_AT_LEAST_EVERY_MS), dbMark(), memory, ...files.map(fileMark)].join("|");
    const last = this.kept.get(name);
    if (last?.marker === marker) return last;
    const { value, ignoring } = build();
    const fresh = { marker, body: JSON.stringify(value), etag: etagOf(ignoring) };
    this.kept.set(name, fresh);
    return fresh;
  }
}
