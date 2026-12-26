import { existsSync, readFileSync, statSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db } from "../src/db.js";
import { ClaudeCodeEngine } from "../src/engine/claude-code.js";
import { agentEnv, engineEnv } from "../src/engine/env.js";
import { redact } from "../src/log.js";
import {
  deleteMcpServer,
  listMcpServers,
  saveMcpServer,
  toggleMcpServer,
  withMcpConfigFile,
} from "../src/mcp-store.js";
import {
  decryptText,
  deleteSecret,
  encryptText,
  getSecret,
  importEnvSecrets,
  listSecretStatus,
  setSecret,
} from "../src/vault.js";

const MASTER = "test-db-master-key-32-chars-minimum";
const ENV_KEYS = [
  "FOREMAN_DB_KEY",
  "LINEAR_API_KEY",
  "GITHUB_TOKEN",
  "DASHBOARD_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "SLACK_WEBHOOK_URL",
  "SMTP_URL",
  "EMAIL_FROM",
  "EMAIL_TO",
];

let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  savedEnv = {};
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  process.env.FOREMAN_DB_KEY = MASTER;
  db().prepare("delete from secrets").run();
  db().prepare("delete from mcp_servers").run();
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

describe("encrypted vault", () => {
  it("encrypts secrets with AES-256-GCM using unique IVs and rejects wrong master key", () => {
    const plain = ["ghp", "superSecretTokenValue987654321"].join("_");
    const a = encryptText(plain);
    const b = encryptText(plain);
    expect(a).not.toBe(b);
    expect(a).not.toContain(plain);
    expect(decryptText(a)).toBe(plain);
    expect(decryptText(a, { FOREMAN_DB_KEY: "wrong-master-key-value" })).toBeNull();
  });

  it("stores only ciphertext in SQLite, redacts logs, and hides plaintext in status", () => {
    const token = "lin_api_secret_value_1234567890";
    setSecret("LINEAR_API_KEY", token);

    const row = db().prepare("select value_enc, hint from secrets where key = ?").get("LINEAR_API_KEY") as { value_enc: string; hint: string };
    expect(row.value_enc.startsWith("v1:")).toBe(true);
    expect(row.value_enc).not.toContain(token);
    expect(row.hint).toBe("••••7890");
    expect(getSecret("LINEAR_API_KEY")).toBe(token);
    expect(redact(`error calling linear with ${token}`)).toBe("error calling linear with [LINEAR_API_KEY]");

    const status = listSecretStatus().find((s) => s.key === "LINEAR_API_KEY")!;
    expect(status.source).toBe("vault");
    expect(status.hint).toBe("••••7890");
    expect(JSON.stringify(status)).not.toContain(token);

    const lockedStatus = listSecretStatus({ FOREMAN_DB_KEY: "different-key" }).find((s) => s.key === "LINEAR_API_KEY")!;
    expect(lockedStatus.locked).toBe(true);
    expect(lockedStatus.source).toBe("none");

    deleteSecret("LINEAR_API_KEY");
    expect(getSecret("LINEAR_API_KEY")).toBeNull();
  });

  it("imports .env keys without overwriting existing vault entries", () => {
    setSecret("GITHUB_TOKEN", "ghp_vault_existing_11111");
    process.env.GITHUB_TOKEN = "ghp_env_ignored_22222";
    process.env.LINEAR_API_KEY = "lin_env_imported_33333";

    const res = importEnvSecrets(false);
    expect(res.imported).toEqual(["LINEAR_API_KEY"]);
    expect(res.skipped).toEqual(["GITHUB_TOKEN"]);
    expect(getSecret("GITHUB_TOKEN")).toBe("ghp_vault_existing_11111");
    expect(getSecret("LINEAR_API_KEY")).toBe("lin_env_imported_33333");
  });

  it("strips all Foreman and LLM keys from agentEnv and injects only requested keys in engineEnv", () => {
    process.env.LINEAR_API_KEY = "lin_env_secret_1234";
    process.env.GITHUB_TOKEN = "ghp_env_secret_1234";
    setSecret("OPENAI_API_KEY", "sk-openai-vault-9999");
    setSecret("GEMINI_API_KEY", "gm-gemini-vault-8888");
    setSecret("CLAUDE_CODE_OAUTH_TOKEN", "sk-ant-oat01-vault-7777");

    const clean = agentEnv();
    expect(clean.FOREMAN_DB_KEY).toBeUndefined();
    expect(clean.LINEAR_API_KEY).toBeUndefined();
    expect(clean.GITHUB_TOKEN).toBeUndefined();
    expect(clean.OPENAI_API_KEY).toBeUndefined();
    expect(clean.GEMINI_API_KEY).toBeUndefined();
    expect(clean.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();

    const codexEnv = engineEnv(["OPENAI_API_KEY"]);
    expect(codexEnv.OPENAI_API_KEY).toBe("sk-openai-vault-9999");
    expect(codexEnv.FOREMAN_DB_KEY).toBeUndefined();
    expect(codexEnv.LINEAR_API_KEY).toBeUndefined();
    expect(codexEnv.GITHUB_TOKEN).toBeUndefined();
    expect(codexEnv.GEMINI_API_KEY).toBeUndefined();
    expect(codexEnv.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  });
});

describe("MCP server store", () => {
  it("encrypts MCP credentials, preserves them on edit, writes ephemeral 0600 config, and cleans up", async () => {
    const saved = saveMcpServer({
      name: "docs",
      enabled: true,
      transport: "http",
      command: "",
      args: [],
      url: "https://mcp.example.com/mcp",
      secrets: { Authorization: "Bearer super-secret-mcp-token-4321" },
      removeSecrets: [],
    });
    expect(saved.secretKeys).toEqual([{ key: "Authorization", hint: "••••4321" }]);
    expect(JSON.stringify(listMcpServers())).not.toContain("super-secret-mcp-token-4321");
    expect(redact("header Bearer super-secret-mcp-token-4321")).toBe("header [MCP_docs_Authorization]");

    saveMcpServer({
      name: "docs",
      enabled: true,
      transport: "http",
      command: "",
      args: [],
      url: "https://mcp.example.com/v2",
      secrets: {},
      removeSecrets: [],
    });

    let createdPath: string | null = null;
    await withMcpConfigFile(async (file) => {
      createdPath = file;
      expect(file).not.toBeNull();
      const mode = statSync(file!).mode & 0o777;
      expect(mode).toBe(0o600);
      const parsed = JSON.parse(readFileSync(file!, "utf8")) as { mcpServers: Record<string, { url: string; headers: Record<string, string> }> };
      expect(parsed.mcpServers.docs?.url).toBe("https://mcp.example.com/v2");
      expect(parsed.mcpServers.docs?.headers.Authorization).toBe("Bearer super-secret-mcp-token-4321");
    });
    expect(existsSync(createdPath!)).toBe(false);

    toggleMcpServer("docs", false);
    await withMcpConfigFile(async (file) => {
      expect(file).toBeNull();
    });

    expect(deleteMcpServer("docs")).toBe(true);
    expect(listMcpServers()).toEqual([]);
  });

  it("passes --mcp-config alongside --strict-mcp-config in ClaudeCodeEngine args", () => {
    const engine = new ClaudeCodeEngine({ model: null, fallbackModel: null, allowedTools: [], bare: "never" });
    const args = engine.args({ cwd: "/tmp", outDir: "/tmp/out", repoInstructions: "", guidelines: "g", prompt: "p", budgetUsd: 1, timeoutMs: 1000, stallMs: 1000 }, false, "/tmp/foreman-mcp/mcp.json");
    expect(args).toContain("--strict-mcp-config");
    const i = args.indexOf("--mcp-config");
    expect(i).toBeGreaterThan(-1);
    expect(args[i + 1]).toBe("/tmp/foreman-mcp/mcp.json");
  });
});
