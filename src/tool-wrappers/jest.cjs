#!/usr/bin/env node
const { runInTurn } = require("../../.foreman/heavy.cjs");

const LIGHT = ["--version", "-v", "--help", "-h", "--watch", "--watchAll", "--listTests", "--showConfig"];

runInTurn(LIGHT, () => require("./foreman-jest.js"));
