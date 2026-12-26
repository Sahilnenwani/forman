import { parseEnv } from "node:util";

export function envValue(text: string, key: string): string {
  return parseEnv(text)[key]?.trim() ?? "";
}

function lineToReplace(lines: string[], key: string): number {
  const active = new RegExp(`^\\s*(export\\s+)?${key}\\s*=`);
  const commented = new RegExp(`^\\s*#\\s*${key}\\s*=`);
  const last = lines.reduce((found, line, i) => (active.test(line) ? i : found), -1);
  if (last >= 0) return last;
  return lines.findIndex((line) => commented.test(line));
}

function append(text: string, entry: string): string {
  if (text === "" || text.endsWith("\n")) return `${text}${entry}\n`;
  return `${text}\n${entry}\n`;
}

export function setEnvValue(text: string, key: string, value: string): string {
  const lines = text.split("\n");
  const at = lineToReplace(lines, key);
  if (at < 0) return append(text, `${key}=${value}`);
  const ending = lines[at]!.endsWith("\r") ? "\r" : "";
  lines[at] = `${key}=${value}${ending}`;
  return lines.join("\n");
}

export function keyProblem(value: string): string | null {
  if (value === "") return "It is empty.";
  if (/\s/.test(value)) return "It has a space or line break in it.";
  if (/["'`]/.test(value)) return "It has quote marks in it. Paste it without them.";
  if (/[#$\\]/.test(value)) return "It has a #, $ or backslash in it, which Docker would read wrongly.";
  if (/[^\x21-\x7e]/.test(value)) return "It has characters that do not belong in a key. Copy it again.";
  return null;
}
