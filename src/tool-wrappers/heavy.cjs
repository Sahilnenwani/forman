const { mkdirSync, readFileSync, statSync } = require("node:fs");
const { createHash } = require("node:crypto");
const { createServer } = require("node:net");
const { join, relative, resolve } = require("node:path");

const WAIT_MS = 30_000;
const RETRY_MS = 100;
const HELD = "FOREMAN_HEAVY_HELD";

const TURN_ADDRESS = process.platform === "linux" ? "\0foreman-heavy" : null;

function tryTurn(address) {
  return new Promise((done) => {
    const server = createServer((socket) => socket.destroy());
    server.unref();
    server.once("error", (err) => done({ busy: err.code === "EADDRINUSE", release: null }));
    server.listen(address, () => done({ busy: false, release: () => server.close() }));
  });
}

async function takeTurn(waitMs = WAIT_MS, address = TURN_ADDRESS) {
  if (!address) return () => undefined;
  const deadline = Date.now() + waitMs;
  for (;;) {
    const turn = await tryTurn(address);
    if (turn.release) return turn.release;
    if (!turn.busy || Date.now() >= deadline) return () => undefined;
    await new Promise((next) => setTimeout(next, RETRY_MS));
  }
}

async function runInTurn(lightFlags, start) {
  const light = process.argv.slice(2).some((arg) => lightFlags.includes(arg));
  if (!light && !process.env[HELD]) {
    await takeTurn();
    process.env[HELD] = "1";
  }
  return start();
}

function readTypecheckArgs(args) {
  const found = { project: ".", noEmit: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--noEmit") found.noEmit = true;
    else if (arg === "--pretty") i += ["true", "false"].includes(args[i + 1]) ? 1 : 0;
    else if ((arg === "-p" || arg === "--project") && args[i + 1]) found.project = args[++i];
    else return null;
  }
  return found;
}

function configFileOf(project) {
  const path = resolve(project);
  const stats = statSync(path, { throwIfNoEntry: false });
  const file = stats?.isDirectory() ? join(path, "tsconfig.json") : path;
  return statSync(file, { throwIfNoEntry: false })?.isFile() ? file : null;
}

function configSaysNoEmit(packageDir, configFile) {
  const ts = require(join(packageDir, "lib", "typescript.js"));
  return ts.readConfigFile(configFile, ts.sys.readFile).config?.compilerOptions?.noEmit === true;
}

function typescriptMajor(packageDir) {
  return Number(JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")).version.split(".")[0]);
}

function cacheFlags(args, packageDir) {
  const wanted = readTypecheckArgs(args);
  if (!wanted || typescriptMajor(packageDir) < 5) return [];
  const configFile = configFileOf(wanted.project);
  if (!configFile) return [];
  if (!wanted.noEmit && !configSaysNoEmit(packageDir, configFile)) return [];
  const modules = resolve(packageDir, "..");
  const cacheDir = join(modules, ".cache", "foreman");
  mkdirSync(cacheDir, { recursive: true });
  const name = createHash("sha1").update(relative(modules, configFile)).digest("hex").slice(0, 12);
  return ["--incremental", "--tsBuildInfoFile", join(cacheDir, `tsc-${name}.tsbuildinfo`)];
}

function withTypecheckCache(args, packageDir) {
  try {
    return [...args, ...cacheFlags(args, packageDir)];
  } catch {
    return args;
  }
}

module.exports = { takeTurn, runInTurn, withTypecheckCache };
