# Settings and commands

Setup fills in the main settings. To change the rest, edit the files. `worker.config.example.yml` and `worker.rules.example.yml` show every part.

`worker.config.yml` says which repos:

| Setting | What to put |
| --- | --- |
| `git` | `authorName` and `authorEmail` for commits |
| `repos` | Each with `name`, `github` (`your-org/web`), `about` (what the repo holds), `labels` (Linear labels that send a ticket here) |
| `verify` | Per repo: check commands, such as `npm ci` and `npm test`. With none, the PR says it was not checked |
| `privatePackages` | Per repo: `true` gives that repo's install step the GitHub token, for private packages |
| `staging` | Per repo: test the change in a real browser. See below |
| `excludedRepos` | Repos never to work in, each with a `reason` |
| `myTicketRepos` | Your own repos. A run asks before it moves to any other repo, and **My tickets** suggests handing those over. Empty means all in `repos` |

For `staging`:

| Setting | What to put |
| --- | --- |
| `enabled`, `beforeMerge`, `afterMerge` | When to check |
| `baseUrl` | Your staging site, used after a merge |
| `devCommand` | Starts the app for checks before a PR, for example `npm run dev -- --port {port}`. It must answer on 127.0.0.1 at `{port}`. Empty runs Vite in `staging` mode with your package manager, which needs a `.env.staging` file in the repo or a saved `STAGING_DOTENV` key |
| `needsLogin` | `false` for an app with no login. When `true`, checks are skipped until `E2E_USER_EMAIL` and `E2E_USER_PASSWORD` are saved |
| `previewCheckName`, `previewBot`, `previewDomain` | Where preview links come from. Empty finds Cloudflare Pages, Vercel and Netlify links. For another host, set all three: the check name, the GitHub login that posts it, and the domain, such as `preview.example.com` |
| `smokeCommand` | An extra test command to run against the site |
| `notes` | Anything the browser agent should know about your app |
| `secrets` | See below |

If `e2e/auth.setup.ts` exists in the repo, Foreman runs it with Playwright to sign in and reuses that session.

`staging.secrets` names saved keys, or values in your staging `.env` file, that tests and the staging agent may use. Names starting with `E2E_` always reach them. So do staging values whose names do not look secret. The local dev server gets the whole staging `.env` file, which you save on the settings page as `STAGING_DOTENV`.

`worker.rules.yml` says which tickets and how. A running Foreman reads changes to it live.

| Setting | What it controls |
| --- | --- |
| `pick.team`, `pick.statuses`, `pick.assignee` | Which tickets are looked at. `me` is the owner of the Linear key |
| `pick.requiredLabels`, `pick.skipLabels`, `pick.maxEstimate` | Which of those are taken |
| `schedule.autoPick` | `true` starts matching tickets by itself, `false` waits for you. When set, it wins over `--manual`. When not set, the loop starts them by itself once `confirmed` is `true`, unless run with `--manual` |
| `confirmed` | `true` once you have checked the pick rules. Setup and the **Get started** card set it |
| `routing.autoRoute` | A ticket with no repo label gets its repo chosen by a model. With one repo and no labels on it, that repo is used without asking |
| `statuses.working`, `statuses.done` | The Linear statuses for "being worked on" and "PR is open". Must match your names |
| `statuses.merged`, `statuses.deployed` | Optional. `merged` is where a ticket goes after its PR merges, with a comment on how to test it. If your deploy moves tickets first, name that status in `deployed` and Foreman waits for it |
| `statuses.handToCreator` | `true` also gives the merged ticket back to its creator for QA |
| `pr.baseBranch` | Where PRs point |
| `review.botLogins` | Your review bot, such as `coderabbitai` |
| `notifiers` | `slack`, `email`, `linear-comment` |
| `guardrails` | Daily cost and run caps, size caps, `blockedPaths`, `protectedBranches` |
| `limits` | Cost, time and retry caps per run |
| `orchestrator` | Which models triage, plan and write. `webSearchEnabled` |
| `supervisor` | `mode`: `stop` (default), `watch` or `off` |

Coding rules for the agent are optional: `guidelines.md` for every repo, `guidelines/<name>.md` for one.

You can change these on the dashboard too. Coding rules and the rule book are under **Rules**. Press **Check** to see what will change before you save. Models and auto run are under **Settings**.

![Editing coding rules, pick rules and auto run on the dashboard](media/rules.gif)

## Commands

| Command | What it does |
| --- | --- |
| `npm start` | Loop, with the dashboard |
| `npm run setup` | The guided setup |
| `npm run doctor` | Check keys, repos, Linear statuses and labels, and the Claude login |
| `npm run dry-run` | List what would be picked |
| `npm run run-once` | One pass. It starts matching tickets even when `schedule.autoPick` is `false` |
| `npm run watch-once` | Only check open Foreman PRs (`-- --dry` changes nothing) |
| `npm run daemon -- --dashboard` | Same as `npm start`. `--interval` is in seconds, default 600. `--manual` starts nothing by itself |
| `npm run dashboard` | Dashboard only |
| `npm run reclaim -- ENG-123` | Put a stuck ticket back |

In Docker, run a command as `docker compose run --rm foreman <command>`, for example `docker compose run --rm foreman reclaim ENG-123`.

## Environment

Setup writes `.env`. You can also save most keys on the dashboard under **Settings, Keys & Vault**. Those are encrypted and win over `.env`. A running Foreman reads them live. Restart it after you change `.env` or `worker.config.yml`.

| Variable | Where to get it, and what it is for |
| --- | --- |
| `FOREMAN_DB_KEY` | Setup makes it. By hand: `openssl rand -hex 24`. Encrypts keys saved on the dashboard. Change it and they cannot be read. Unlocks the dashboard when `DASHBOARD_TOKEN` is not set |
| `DASHBOARD_TOKEN` | Setup makes it. A separate dashboard password |
| `LINEAR_API_KEY` | https://linear.app/settings/account/security |
| `GITHUB_TOKEN` | See [GitHub token](SETUP.md#github-token) |
| `CLAUDE_CODE_OAUTH_TOKEN` | Run `claude setup-token`. Uses your Claude subscription |
| `ANTHROPIC_API_KEY` | Use instead of the token above to pay per API call |
| `OPENAI_API_KEY` | For the Codex engine |
| `GEMINI_API_KEY` | For cross review with Gemini |
| `SLACK_WEBHOOK_URL` | Optional. A Slack app's incoming webhook |
| `SMTP_URL`, `EMAIL_FROM`, `EMAIL_TO` | Optional. Email notices |
| `FOREMAN_PASS_ENV` | Optional. Comma separated names of extra variables that agents and repo commands may see |
| `DASHBOARD_HOST`, `DASHBOARD_PORT` | Default `127.0.0.1` and `4317`. Compose sets its own |
| `DASHBOARD_PUBLIC_URL` | Address used in links Foreman sends |
| `FOREMAN_PORT` | Compose only. Port on your computer, default `4318` |
| `FOREMAN_OWNER` | Name of this worker. Defaults to the host name |
| `FOREMAN_STATE` | State folder, default `.worker-state`. Leave unset in Docker |
| `FOREMAN_CONFIG` | Folder for the rules and guidelines, default this folder. Leave unset in Docker |

The dashboard buttons are view only when neither `FOREMAN_DB_KEY` nor `DASHBOARD_TOKEN` is set.

Agents and repo commands get a short list of variables. Basics, proxy settings, and most `CLAUDE_*` and `ANTHROPIC_*` settings pass by default. Name `ANTHROPIC_AUTH_TOKEN`, `AWS_*` or `GOOGLE_*` logins in `FOREMAN_PASS_ENV`. Foreman's own secrets cannot be added there. The list is in `src/engine/env.ts`.
