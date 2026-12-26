#!/usr/bin/env node
import { createRequire } from "node:module";

const { runInTurn } = createRequire(import.meta.url)("../.foreman/heavy.cjs");

const LIGHT = ["--version", "-v", "--help", "-h", "--watch", "-w", "watch", "dev", "list"];

await runInTurn(LIGHT, () => import("./foreman-vitest.mjs"));
