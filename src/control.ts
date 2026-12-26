import { readFileSync } from "node:fs";
import { z } from "zod";
import { isMissing, statePath, writeAtomic } from "./state.js";

const controlSchema = z.object({
  halted: z.boolean().default(false),
  reason: z.string().default(""),
  by: z.string().default(""),
  at: z.string().default(""),
  stopRuns: z.array(z.string()).default([]),
});

export type Control = z.infer<typeof controlSchema>;

const FILE = "control.json";
const KEEP_STOPS = 100;

function open(): Control {
  return { halted: false, reason: "", by: "", at: "", stopRuns: [] };
}

function unreadable(): Control {
  return { ...open(), halted: true, reason: "control.json could not be read, fix or delete it, then resume", by: "worker" };
}

function parse(text: string): Control | null {
  try {
    const parsed = controlSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function readControl(): Control {
  let text: string;
  try {
    text = readFileSync(statePath(FILE), "utf8");
  } catch (err) {
    return isMissing(err) ? open() : unreadable();
  }
  return parse(text) ?? unreadable();
}

function writeControl(control: Control): void {
  writeAtomic(FILE, `${JSON.stringify(control, null, 2)}\n`);
}

export function halt(reason: string, by: string): Control {
  const next = { ...readControl(), halted: true, reason, by, at: new Date().toISOString() };
  writeControl(next);
  return next;
}

export function resume(): Control {
  const next = open();
  writeControl(next);
  return next;
}

export function requestStop(runId: string): Control {
  const current = readControl();
  if (current.stopRuns.includes(runId)) return current;
  const next = { ...current, stopRuns: [...current.stopRuns, runId].slice(-KEEP_STOPS) };
  writeControl(next);
  return next;
}
