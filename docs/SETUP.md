# Setup

The short version is in the [README](../README.md). This page has every step, what setup asks and how to run your first ticket. For Docker, see [DOCKER.md](DOCKER.md).

## You need

1. git.
2. A Linear account that can make a personal API key. An admin can turn this off for members.
3. A GitHub account that can push to your repos. Setup helps you make the token.
4. A Claude subscription or an Anthropic API key.
5. For "on this computer": Node 24 or newer, and Claude Code (`npm install -g @anthropic-ai/claude-code`), logged in by running `claude`, or an API key.
6. For "with Docker": Docker with Compose 2.24 or newer. No Node needed. A Claude subscription token is made with `claude setup-token`, so it needs a computer with Claude Code. Without one, use an Anthropic API key.

## Install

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

## What setup asks

1. A Linear API key. It prints the page where you make one.
2. A GitHub token. It prints a link to GitHub's token page with the permissions already filled in.
3. Claude. On this computer it checks your Claude Code login. In Docker it asks for the token or API key.
4. Which repos. It suggests the checks to run from each repo. These are what Foreman runs before a pull request.
5. Which Linear team and tickets, and whether Foreman should start them by itself. Keep the answer **No** for your first run.

Keys are hidden as you paste them. Press Enter to take the value in brackets or to skip a step. Setup writes `.env`, `worker.config.yml` and `worker.rules.yml` (in Docker the rules go to the `/state` volume). Run it again at any time with `npm run setup`, or `docker compose run --rm setup` in Docker.

Foreman picks nothing by itself until the rules are confirmed, in setup or on the dashboard's **Get started** card. If you answered **No** in setup, you keep starting each ticket by hand.

## GitHub token

A fine-grained token, limited to the repos Foreman may touch, needs:

1. Read and write: Contents, Pull requests, Issues.
2. Read: Actions, Commit statuses, Metadata.

GitHub offers no "Checks" permission for fine-grained tokens, and its docs say they cannot read check runs on private repos. Foreman then does not see those failed checks. A classic token with the `repo` scope can, but it reaches every repo your account can. We have not proven this with every kind of repo. `doctor` shows a `note` when your token cannot read checks.

The token also decides which repos **Start run** offers: every repo it can push to under the owners in your config. On GitHub, protect your main branches and require a pull request with an approval, so the token cannot push to them or merge on its own.

## What Foreman can do to your repos

It pushes its own branches (and can delete one again when it rolls a push back), opens and updates pull requests and comments on them. It never merges, and it refuses to push `main`, `master`, `dev`, `develop`, `trunk`, your base branch or anything in `protectedBranches`. It runs an AI agent and your repos' code with your keys, so read [SECURITY.md](../SECURITY.md) first.

## Your first ticket

On GitHub, first protect your base branch: require a pull request with an approval. Without the approval rule the token itself could still merge.

1. See what Foreman would pick. This changes nothing in Linear or GitHub. With more than one repo it may ask Claude which one suits a ticket.

   ```sh
   npm run dry-run
   ```

   In Docker: `docker compose run --rm foreman dry-run`. You should see one line per ticket and a count such as `1 picked, 0 skipped`. If you see none, check that a ticket is in your pick status and assigned as your rules say.
2. On the dashboard press **Start run**, choose a repo next to a ticket and press **Start**. The list shows your open tickets, and the search box finds any other ticket on the team. One that is not in a pick status is moved there first, and its row says so. The label and estimate rules do not apply to a hand start.
3. Watch it under **Running now** on **Today**. Foreman moves the ticket to `statuses.working`, writes the change, runs the repo's checks, opens a pull request and moves the ticket to `statuses.done`. If it has a question, it appears under **Needs you** and on the Linear ticket.
4. Review the pull request on GitHub and merge it yourself. Foreman may first add fixes for review findings and failed CI checks.

## How to stop it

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

## Daily use

1. **Start:** press **Start run**. With `schedule.autoPick` on, also give a ticket your required label in a pick status.
2. **Stop:** **Stop run** or **Stop all**, as above.
3. **Answer:** reply on the Linear ticket, or use **Needs you** on the dashboard.
4. **Approve:** approval questions have **Approve** and **Reject**. Set an entry under `outbound` to `approve` to check messages before they are sent.
5. **Merge:** review the PR on GitHub and merge it yourself.

Every command is in [SETTINGS.md](SETTINGS.md#commands).
