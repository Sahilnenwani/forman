#!/usr/bin/env node
const { resolve } = require("node:path");
const { runInTurn, withTypecheckCache } = require("../../.foreman/heavy.cjs");

const LIGHT = ["--version", "-v", "--help", "-h", "--init", "--showConfig", "--watch", "-w"];

runInTurn(LIGHT, () => {
  process.argv = [...process.argv.slice(0, 2), ...withTypecheckCache(process.argv.slice(2), resolve(__dirname, ".."))];
  require("./foreman-tsc");
});
