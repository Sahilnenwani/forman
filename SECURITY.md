# Security

Foreman runs an AI agent, and the code of the repos you give it, on your machine and with your keys. Read this page before you point it at anything that matters.

## Report a problem

Use "Report a vulnerability" on the Security tab of this repository. Please do not open a public issue for a security problem.

## Run it safely

1. Run it in Docker. It also runs directly on your computer, but there the agent can read whatever your user can read.
2. Start it with `docker compose up -d`, which sets `no-new-privileges`, drops all capabilities and limits memory. With plain `docker run`, set all three yourself. [docs/DOCKER.md](docs/DOCKER.md#without-compose) has the command.
3. Publish the page on `127.0.0.1` only. Put it behind a VPN or a login proxy with TLS if others need it.
4. Use a GitHub fine-grained token limited to the repos Foreman may change. Do not give it admin rights or access to your whole account. GitHub's docs say such a token cannot read check runs on private repos. A classic token with the `repo` scope can, but it reaches every repo your account can. We have not proven this with every kind of repo.
5. Protect your base branch. Foreman never merges, but branch protection is what enforces it.
6. Set two different random values for `FOREMAN_DB_KEY` and `DASHBOARD_TOKEN`, each made with `openssl rand -hex 24`. If only one is set, it does both jobs.
7. Use a throwaway test account for staging logins, never a real user or an admin.
8. Run `chmod 600 .env`.
9. Never publish the image you build. It copies your `worker.config.yml`, and `worker.rules.yml` if it is in the clone.

## Who can steer the agent

Ticket text, comments, review findings, repo files and web pages all reach the model. Any of them can try to talk it into something else. This is called prompt injection, and no filter stops all of it.

1. **Linear**: any member of your workspace can write a ticket or answer a question. The agent also reads a plain reply to an approval question and may act on it. Anyone who can add the pick-up label can start a run.
2. **GitHub, public repo**: only people with write access can instruct Foreman through comments and reviews. Others are ignored. Review bots count as findings.
3. **GitHub, private repo**: everyone who can comment is trusted.
4. **The page**: whoever has the dashboard token can run programs on the machine, because an MCP server or an engine command is a program. Treat that token like a shell login.
5. **MCP servers and skills**: they run with the agent or guide it. Add only ones you trust.

## What Foreman does to limit damage

1. It pushes only its own branches, only the exact commit it checked, and never merges.
2. Outside text is wrapped in tags the text itself cannot close.
3. Agents, installs and repo commands start with a short allow list of environment variables. Foreman's own Linear, GitHub, dashboard and database keys are never on it.
4. With Claude Code, planning, review, questions and ticket checks run with fewer tools and without the repo's hooks. Building runs with the full tool list and with hooks.
5. Files that a repo or an agent wrote are read only when they really sit inside that folder, so a link cannot point Foreman at its own files.
6. Saved keys are encrypted with AES-256-GCM. Known key values are removed from logs, comments, pull requests and messages.
7. In the Docker image the main process cannot be inspected by other processes, so `FOREMAN_DB_KEY` cannot be read from its environment.
8. Limits on cost, runs a day, changed files, changed lines and blocked paths stop a run that grows too large.

## Known limits

These are real gaps, not theory. Plan around them.

1. **One user for everything.** Foreman, the agent and your repos' scripts run as the same user. A hostile script can read other work folders, the encrypted database file, the environment of a short-lived helper process, and an MCP settings file while an agent uses it.
2. **The agent can run any code.** The default allowed tools include `node`, `python`, `npm`, `npx` and similar. The deny rules stop the obvious routes, not a determined script.
3. **The model key is in the agent's environment.** Claude Code or Codex needs it. Use a key with a spending limit.
4. **Open network.** Nothing limits where the agent or a script connects. Add your own firewall rules if your code is sensitive. Web search during planning can also carry text out; the example rules turn it off.
5. **Shared caches.** Installed packages and package caches are shared between tickets, so a poisoned package from one run can reach a later one. Delete the state volume if you suspect that.
6. **Repo commands run changed code.** The `verify` commands, installs and staging checks run what the agent just wrote. The local staging server also gets the whole `.env.staging`, so keep only test values in it.
7. **`privatePackages: true`** gives that repo's install step a GitHub login, which install scripts can read. Leave it off unless the repo needs it.
8. **Other engines have fewer limits.** The tool rules and the cost cap work only with Claude Code. Codex uses its own sandbox and reports no cost, so only the time, run and size limits apply to it.
9. **The supervisor is a safety net.** It checks on a timer and can miss something that happens between two checks.
10. **Key removal in text matches exact values.** A key that was split or encoded is not caught.

If you run code from people you do not trust, use a separate machine and separate accounts for it.
