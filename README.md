# Foreman

Foreman takes Linear tickets and has Claude Code (or Codex) make the change. It opens a GitHub pull request, then fixes review findings and failed CI checks on it. You review and merge. How it works inside: [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md).

**What it can do to your repos:** it pushes its own branches (and can delete one again when it rolls a push back), opens and updates pull requests and comments on them, but it never merges and refuses to push `main`, `master`, `dev`, `develop`, `trunk`, your base branch or anything in `protectedBranches`. It runs an AI agent and your repos' code with your keys, so read [SECURITY.md](SECURITY.md) first.

## You need

1. git.
2. A Linear account that can make a personal API key. An admin can turn this off for members.
3. A GitHub account that can push to your repos. Setup helps you make the token.
4. A Claude subscription or an Anthropic API key.
5. For "on this computer": Node 24 or newer, and Claude Code (`npm install -g @anthropic-ai/claude-code`), logged in by running `claude`, or an API key.
6. For "with Docker": Docker with Compose 2.24 or newer. No Node needed. A Claude subscription token is made with `claude setup-token`, so it needs a computer with Claude Code. Without one, use an Anthropic API key.

## Quick start

Pick one. Docker is the safer choice. On your own computer the agent can read whatever your user can read.

### On this computer

1. Get the code and install it. You should see npm finish with no errors.

   ```sh
   git clone https://github.com/Sahilnenwani/forman.git
   cd forman
   npm ci
   ```

2. Start Foreman.

   ```sh
   npm start
   ```

   You should see `Let's set up Foreman.` and five steps: Linear, GitHub, Claude, Repos, Tickets. See [What setup asks](#what-setup-asks).
3. At the end you should see either `Everything is ready.` or `Still to fix:` with the fix under each problem. Then Foreman starts and prints `Dashboard on http://127.0.0.1:4317` and a link.
4. Open the link. It unlocks the dashboard once and works for 10 minutes. You should see the **Today** page.

### With Docker

1. Get the code.

   ```sh
   git clone https://github.com/Sahilnenwani/forman.git
   cd forman
   ```

2. Have a Claude token or an Anthropic API key ready. Make the token with `claude setup-token` on a computer that has Claude Code. Docker cannot use the Claude login on your computer.
3. Run setup. The first time, Docker builds the image, so this takes a while. You should then see the same five steps.

   ```sh
   docker compose run --rm setup
   ```

4. Start Foreman. You should see the container reported as started.

   ```sh
   docker compose up -d
   ```

5. Open http://127.0.0.1:4318, press **Unlock** and paste `DASHBOARD_TOKEN` from the `.env` file. You should see the **Today** page.
6. To check the install again later, run this. Each line starts with `ok`, `note` or `FAIL`. A `note` is not a failure.

   ```sh
   docker compose run --rm foreman doctor
   ```

On Linux the container writes into your clone as user id 1000. If `id -u` prints something else, run `sudo chown -R 1000:1000 .` before setup and `sudo chown -R "$(id -u):$(id -g)" .` after it.

### What setup asks

1. A Linear API key. It prints the page where you make one.
2. A GitHub token. It prints a link to GitHub's token page with the permissions already filled in.
3. Claude. On this computer it checks your Claude Code login. In Docker it asks for the token or API key.
4. Which repos. It suggests the checks to run from each repo. These are what Foreman runs before a pull request.
5. Which Linear team and tickets, and whether Foreman should start them by itself. Keep the answer **No** for your first run.

Keys are hidden as you paste them. Press Enter to take the value in brackets or to skip a step. Setup writes `.env`, `worker.config.yml` and `worker.rules.yml` (in Docker the rules go to the `/state` volume). Run it again at any time with `npm run setup`, or `docker compose run --rm setup` in Docker.

Foreman picks nothing by itself until the rules are confirmed, in setup or on the dashboard's **Get started** card. If you answered **No** in setup, you keep starting each ticket by hand.

## Your first ticket

On GitHub, first protect your base branch: require a pull request with an approval. Without the approval rule the token itself could still merge.

1. See what Foreman would pick. This changes nothing in Linear or GitHub. With more than one repo it may ask Claude which one suits a ticket.

   ```sh
   npm run dry-run
   ```

   In Docker: `docker compose run --rm foreman dry-run`. You should see one line per ticket and a count such as `1 picked, 0 skipped`. If you see none, check that a ticket is in your pick status and assigned as your rules say.
2. On the dashboard press **Start run**, choose a repo next to a ticket and press **Start**. The list shows tickets in a pick status that match your assignee rule. The label and estimate rules do not apply to a hand start.
3. Watch it under **Running now** on **Today**. Foreman moves the ticket to `statuses.working`, writes the change, runs the repo's checks, opens a pull request and moves the ticket to `statuses.done`. If it has a question, it appears under **Needs you** and on the Linear ticket.
4. Review the pull request on GitHub and merge it yourself. Foreman may first add fixes for review findings and failed CI checks.

### How to stop it

1. **Stop run** ends one run.
2. **Stop all** ends every run and starts nothing until you press **Resume**.
3. Ctrl+C ends `npm start`. In Docker use `docker compose stop`.

Stopping kills the agent and its commands, nothing more is pushed, and the ticket goes back to your first pick status.

Limits that stop it for you, set in `worker.rules.yml` or on the dashboard's **Rules** page:

| Setting | Default | What happens |
| --- | --- | --- |
| `limits.costCapUsd` | 5 | Spend cap for one run. Claude Code only |
| `guardrails.dailyCostCapUsd` | 25 | No new runs that day |
| `guardrails.maxRunsPerDay` | 10 | No new runs that day |
| `guardrails.haltAfterFailures` | 3 | This many failures in a row halts Foreman. 0 turns it off |

## Troubleshooting

Run `npm run doctor` (Docker: `docker compose run --rm foreman doctor`) first. In Docker, "run setup" means `docker compose run --rm setup`, then `docker compose up -d --force-recreate`.

| What you see | Cause | Fix |
| --- | --- | --- |
| `Foreman is not set up in this folder yet (no worker.config.yml)` | Started without a terminal before setup | Run setup |
| `The rules for picking tickets are not confirmed yet` or `pick rules: not confirmed yet` | Setup did not save the rules | Run setup, or confirm on the dashboard |
| `Setup is not finished. Continue it now?` | Same, seen on `npm start` | Press Enter to finish, or `n` to start and pick by hand |
| `LINEAR_API_KEY: not set`, `GITHUB_TOKEN: not set` or `Missing keys:` | No key saved | Run setup, or save it under **Settings, Keys & Vault** |
| `Linear did not accept that key` or `GitHub did not accept that key` | Wrong or expired key | Make a new one and paste it in full |
| `bind source path does not exist` with `worker.config.yml` | `docker compose up` before setup | Run setup |
| `Claude could not choose a repo` | Claude did not answer, often a wrong token or key | Save a new one under **Settings, Keys & Vault**. You can still press **Start run** and choose the repo yourself |
| `this is the example repo` or `no repos yet` | No real repo chosen | Run setup |
| `the token cannot push to this repo` | Token permissions | Give it Contents, Pull requests and Issues write on that repo |
| `can push, but this token cannot read CI checks here` (a `note`) | Fine-grained token on a repo where checks are hidden from it | See [GitHub token](#github-token) |
| `linear statuses: missing:` or `linear labels: missing:` | Names in your files do not exist in Linear | Run setup, or create or change them |
| `claude auth: Claude Code is not signed in` | No login on this computer | Run `claude` and sign in |
| `no Claude login for Docker` | No token or key | Run `claude setup-token`, then run setup |
| `bare mode needs ANTHROPIC_API_KEY` | `engines.claude-code.bare` is `always` | Save the key, or set it to `auto` |
| `claude did not run` | Claude Code is not installed | `npm install -g @anthropic-ai/claude-code` |
| `disabled, missing` | A notifier has no secret | Add it under **Settings, Keys & Vault**, or remove the notifier |
| `Could not write ... Check that you are allowed to change files there` | Setup cannot write the clone | Fix the folder's owner. See the Linux note under Quick start |
| `the worker is halted (...)` | **Stop all**, or too many failures | Read the reason, then press **Resume** |
| `control.json could not be read` | Damaged stop switch file | Fix or delete `control.json` in the state folder, then **Resume** |
| `daily spend cap reached` or `daily run cap reached` | A daily limit | Wait for the next day (UTC), or raise it |
| `--manual needs --dashboard` | `daemon --manual` without the page | Add `--dashboard` |
| `before listening on` | The dashboard is open to the network with no token, or a short one | Set `DASHBOARD_TOKEN` with 16 characters or more |
| `Could not unlock with this link` | The link was used or is older than 10 minutes | Press **Unlock** and paste `DASHBOARD_TOKEN` |

## Environment

Setup writes `.env`. You can also save most keys on the dashboard under **Settings, Keys & Vault**. Those are encrypted and win over `.env`. A running Foreman reads them live. Restart it after you change `.env` or `worker.config.yml`.

| Variable | Where to get it, and what it is for |
| --- | --- |
| `FOREMAN_DB_KEY` | Setup makes it. By hand: `openssl rand -hex 24`. Encrypts keys saved on the dashboard. Change it and they cannot be read. Unlocks the dashboard when `DASHBOARD_TOKEN` is not set |
| `DASHBOARD_TOKEN` | Setup makes it. A separate dashboard password |
| `LINEAR_API_KEY` | https://linear.app/settings/account/security |
| `GITHUB_TOKEN` | See [GitHub token](#github-token) |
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

### GitHub token

A fine-grained token, limited to the repos Foreman may touch, needs:

1. Read and write: Contents, Pull requests, Issues.
2. Read: Actions, Commit statuses, Metadata.

GitHub offers no "Checks" permission for fine-grained tokens, and its docs say they cannot read check runs on private repos. Foreman then does not see those failed checks. A classic token with the `repo` scope can, but it reaches every repo your account can. We have not proven this with every kind of repo. `doctor` shows a `note` when your token cannot read checks.

The token also decides which repos **Start run** offers: every repo it can push to under the owners in your config. On GitHub, protect your main branches and require a pull request with an approval, so the token cannot push to them or merge on its own.

## Settings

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
| `myTicketRepos` | Repos the **My tickets** page treats as Foreman's. Empty means all in `repos` |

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

## Daily use

1. **Start:** press **Start run**. With `schedule.autoPick` on, also give a ticket your required label in a pick status.
2. **Stop:** **Stop run** or **Stop all**, as above.
3. **Answer:** reply on the Linear ticket, or use **Needs you** on the dashboard.
4. **Approve:** approval questions have **Approve** and **Reject**. Set an entry under `outbound` to `approve` to check messages before they are sent.
5. **Merge:** review the PR on GitHub and merge it yourself.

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

## Docker details

1. After you change `.env` or `worker.config.yml`: `docker compose up -d --force-recreate`.
2. After you update the code: `docker compose up -d --build`.
3. `worker.config.yml` is mounted read-only from your clone. The rules and guidelines live in the `/state` volume. Change them on the dashboard **Rules** page.
4. `docker compose down -v` deletes that volume, with your rules, saved keys and history.
5. The port is published on your computer only. Set `FOREMAN_PORT` in `.env` to change it.
6. **Never push the image to a public registry.** A build copies your `worker.config.yml` into it, and `worker.rules.yml` if it is in the clone.
7. Codex is left out of the image unless you build with `docker compose build --build-arg CODEX_VERSION=<version>`.

Without Compose: run `npm run setup` on this computer first (needs Node), and put `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` in `.env`. Then:

```sh
docker build -t foreman .
docker run -d --name foreman \
  -v foreman-state:/state \
  -v "$PWD/worker.config.yml:/app/worker.config.yml:ro" \
  --env-file .env \
  -e DASHBOARD_HOST=0.0.0.0 -e DASHBOARD_PORT=4317 \
  -p 127.0.0.1:4318:4317 \
  --security-opt no-new-privileges \
  --cap-drop ALL \
  --memory 6g \
  --restart unless-stopped \
  foreman daemon --dashboard
```

The rules and guidelines are copied into the volume on the first start.

## Development

```sh
npm test
npx tsc --noEmit
```

| Folder | Holds |
| --- | --- |
| `src` | Runner, watcher and command line |
| `src/engine` | Running the agent |
| `src/selector` | Picking and routing tickets |
| `src/dashboard` | The web page |
| `src/onboarding` | Guided setup |
| `src/supervisor` | Watching live runs |
| `src/tracker`, `src/github`, `src/notifier` | Linear, GitHub, messages |
| `test` | Tests and demo tickets |

Licence: not chosen yet. Until a `LICENSE` file is added, all rights are reserved. Third-party parts keep the licences in `THIRD-PARTY-NOTICES.md`.
