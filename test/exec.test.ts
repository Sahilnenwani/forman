import { describe, expect, it } from "vitest";
import { execRaw } from "../src/exec.js";

describe("execRaw", () => {
  it("does not crash with unhandled EPIPE when a child exits before reading large stdin", async () => {
    const bigInput = "x".repeat(256 * 1024);
    const res = await execRaw("node", ["-e", "process.exit(1)"], { input: bigInput, timeoutMs: 5000 });
    expect(res.code).toBe(1);
  });

  it("runs commands without stdin cleanly", async () => {
    const res = await execRaw("node", ["-e", "console.log('ok')"], { timeoutMs: 5000 });
    expect(res.code).toBe(0);
    expect(res.stdout.trim()).toBe("ok");
  });

  it("reaps orphaned grandchildren holding stdout open after the main child exits", async () => {
    const res = await execRaw("sh", ["-c", "sleep 30 & echo done"], { timeoutMs: 10_000 });
    expect(res.code).toBe(0);
    expect(res.stdout.trim()).toBe("done");
    expect(res.stopped).toBeNull();
  });

  it("keeps only the chosen lines, even split across chunks or without a last newline, and still reports every line", async () => {
    const script = "process.stdout.write('noise\\nkeep o'); setTimeout(() => process.stdout.write('ne\\nnoise\\nkeep two'), 50)";
    const seen: string[] = [];
    const res = await execRaw("node", ["-e", script], { timeoutMs: 5000, onLine: (l) => seen.push(l), keepLine: (l) => l.startsWith("keep") });
    expect(res.stdout).toBe("keep one\nkeep two");
    expect(seen).toEqual(["noise", "keep one", "noise"]);
  });
});
