import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach } from "vitest";

beforeEach(() => {
  process.env.FOREMAN_STATE = mkdtempSync(join(tmpdir(), "tw-state-"));
});
