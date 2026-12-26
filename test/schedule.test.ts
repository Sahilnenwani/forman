import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { isWithinActiveHours } from "../src/health.js";
import { readScheduleSettings, saveScheduleSettings } from "../src/rules-file.js";

describe("schedule settings and active hours", () => {
  it("reads defaults and persists live schedule updates", () => {
    const dir = mkdtempSync(join(tmpdir(), "foreman-sched-"));
    try {
      const rulesFile = join(dir, "worker.rules.yml");
      copyFileSync(resolve("test/fixtures/worker.rules.yml"), rulesFile);

      const initial = readScheduleSettings(rulesFile, true, 600);
      expect(initial).toMatchObject({
        autoPick: false,
        intervalMinutes: 10,
        watchPollSeconds: 120,
        maxTicketsPerRun: 1,
        activeHours: null,
      });

      const saved = saveScheduleSettings(
        rulesFile,
        {
          autoPick: true,
          intervalMinutes: 15,
          watchPollSeconds: 60,
          maxTicketsPerRun: 2,
          maxRunsPerDay: 25,
          activeHours: "09:00-21:00",
        },
        initial.hash,
      );
      expect(saved).toMatchObject({
        autoPick: true,
        intervalMinutes: 15,
        watchPollSeconds: 60,
        maxTicketsPerRun: 2,
        maxRunsPerDay: 25,
        activeHours: "09:00-21:00",
      });
      expect(readScheduleSettings(rulesFile, true, 600)).toMatchObject({
        autoPick: true,
        intervalMinutes: 15,
        watchPollSeconds: 60,
        maxTicketsPerRun: 2,
        maxRunsPerDay: 25,
        activeHours: "09:00-21:00",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("evaluates daytime and overnight active windows accurately", () => {
    const at = (h: number, m: number) => new Date(2026, 11, 6, h, m, 0);
    expect(isWithinActiveHours(null, at(3, 0))).toBe(true);
    expect(isWithinActiveHours("09:00-21:00", at(9, 0))).toBe(true);
    expect(isWithinActiveHours("09:00-21:00", at(15, 30))).toBe(true);
    expect(isWithinActiveHours("09:00-21:00", at(21, 0))).toBe(false);
    expect(isWithinActiveHours("22:00-06:00", at(23, 30))).toBe(true);
    expect(isWithinActiveHours("22:00-06:00", at(4, 15))).toBe(true);
    expect(isWithinActiveHours("22:00-06:00", at(12, 0))).toBe(false);
  });
});
