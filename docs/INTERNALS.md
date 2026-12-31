# Inside Foreman

Every rule, limit and file, for people changing Foreman or chasing an odd run. For the short tour, read [HOW-IT-WORKS.md](HOW-IT-WORKS.md).

## Flow

1. Selector: Linear tickets of `pick.team` in the pick statuses, checked against `worker.rules.yml`.
2. Routing: the ticket's labels pick the repo (`worker.config.yml`). A ticket with no repo label gets its repo chosen by a model when `routing.autoRoute` is on, or goes straight to the only repo when just one is set up and it has no labels. An excluded repo means skip, and so do two repos unless `routing.allowMultiRepo` is on. A ticket started by hand from the dashboard skips the pick rules but must be in a pick status. Foreman suggests its repos (`src/repo-picker.ts`: batched model calls, cached in `repo-picks.json`, labels as the fallback), and you can change them before Start. A hand picked run may use up to 5 repos, with one PR per changed repo. The dialog lists the config repos plus every repo under the same GitHub owners the token can push to, except `excludedRepos`. A repo picked outside the config is saved to `manual-repos.json` in the state folder, so the PR watcher follows it.
3. Claim: re-reads the ticket, checks GitHub for an open Foreman PR, moves it to `statuses.working` and comments "Taken up". If two workers claim at once, the earlier comment wins. The owner, repo, attempt number, branch and heartbeat are kept in the local database. The heartbeat is refreshed every `leaseMinutes / 3`.
4. Runner: fresh checkout of `pr.baseBranch` in a temp folder, a new `<type>/<kebab>` branch, the agent run, then all changes squashed into one commit.
5. Verify: runs the repo's `verify` commands from `worker.config.yml`. If any fail, the agent gets a fresh run with the failing output, up to `verifyRetries` times and within `costCapUsd`. Then push, PR, and the ticket moves to `statuses.done`. If checks still fail, the PR opens as a draft with the failures listed. The PR body has a "Checks" section, which says when nothing was verified.
6. Question: when the ticket is unclear, or a step needs sign off, the agent asks instead of guessing. See "Questions and approvals".
7. Blocked, failed or stopped: the required labels are removed, the ticket goes back to the first entry in `pick.statuses`, and you are notified. A blocked or failed run also leaves a comment asking a person to take over.
8. Watcher: between passes, each open Foreman PR is checked every `watch.pollSeconds`. It waits for CI and for a review bot in `review.botLogins` to look at the latest commit, up to `reviewWaitHours`. Open findings, failed checks or a merge conflict start a fix round, limited by `fixRounds`, `conflictRounds` and `costCapUsd`. A fix that fails the repo's `verify` commands is not pushed, and the round comment says so. With nothing open, the ready check runs (see [Before a PR is called ready](#before-a-pr-is-called-ready)) and then you are told the PR is ready. A separate check asks GitHub every 30 seconds which open PRs were merged or closed, in one request, so a merge is picked up even while a fix round is running.
9. Recovery: at the start of each pass, tickets in `statuses.working` that have a claim and still carry the required labels are checked. If the Foreman PR exists, the ticket moves to `statuses.done`. If the heartbeat is older than `leaseMinutes`, the claim is released and the ticket goes back. After `maxAttempts` claims, the required labels are removed and a person is asked to take over. A retry reuses the earlier branch name when that branch is not on GitHub. It does not force push. When fixes keep failing, Foreman builds the ticket again: see [Starting over](#starting-over).

PR markers, round comments and questions live in Linear and GitHub. Claims, run history, the journal and dashboard answers not yet posted live in the local database, so keep the state folder. If it is lost, a ticket can stay in the working status until you run `npm run reclaim -- ENG-123`.

## Final review

Runs only with the Claude Code engine and the orchestrator on (`orchestrator.finalReviewEnabled`). Code is in `src/audit.ts` and `architectFinalReview` in `src/runner.ts`.

1. The plan lists every separate thing the ticket asks for. The coding agent works to that list and the reviewer marks each one met, not met or not tested, with the proof.
2. The reviewer names the changed files it read. Foreman compares that with the real diff. If files are missing it asks once more for those files only. Files still unread are named on the PR. Deleted files and lockfiles do not count.
3. A serious problem, or a requirement that is not met, gets one fix and then one second review. There is no third round.
4. If a serious point is still open, the PR stays a draft until a person marks it ready. Other points are only listed.
5. A review that crashed, or was skipped because the run was near `costCapUsd`, is recorded as such and never counts as a pass. If code changed after the review, the PR says so.
6. The result is on the PR and in the run's Overview tab.

## Before a PR is called ready

Bots only comment on what they notice, so Foreman reads the whole change once more itself. Code is in `src/ready-check.ts`. It needs the final review to be on. It runs when any of these is true:

1. The first final review did not finish, or code changed after it.
2. A fix round pushed code since Foreman last read the whole change.
3. A review bot left a remark marked optional, such as "Suggestion (not blocking)". An optional remark never starts a fix round by itself. The reviewer checks it against the code and only a real problem gets fixed.

What happens next:

1. Real problems are fixed and pushed. Then the PR waits for the bots again.
2. A serious problem that is still there after the fix makes Foreman start over.
3. A review that cannot finish is tried once more. If it fails again, Foreman asks a person instead of calling the PR ready.
4. There are at most two of these reviews per version. If code changes after the second one, the ready note says to read that update by hand.

## Starting over

Foreman builds the ticket again from the base branch when more patches would not help. Code is in `src/restart.ts`. The reasons:

1. Fix rounds keep breaking the same file: for the second time, a review finds a bug in lines that an earlier fix round wrote there. This is read from git, not guessed.
2. The approach check of a fix round says the design is wrong.
3. The full review still finds a serious problem after its own fix.
4. The supervisor stops a run because it goes in circles or is on the wrong path. That run starts again once from a clean copy. A run stopped for breaking a hard rule, or by you, is never started over.

The new version starts from a fresh plan that includes what went wrong. It lands as a new commit on the same branch, so the old commits stay in the history and nothing is force pushed. The PR gets a new description and a comment that says why.

Limits:

1. Once per PR. If the second version fails in the same way, Foreman stops and asks on the PR. It goes on after you reply there.
2. The new version gets its own `fixRounds` and `costCapUsd`. The daily limits still count everything.
3. If someone else pushed to the branch, Foreman asks first and changes nothing.
4. If the approach check cannot finish, Foreman does not patch without it. It asks.

## CI that also fails on the base branch

When a check fails on a PR, the watcher looks at the same check on the base branch. If it fails there too, it still gets one fix round, because the branch may have added its own failure. After that round it no longer uses up fix rounds, and the hand-off note names it. This needs GitHub to have check results on the latest commit of the base branch.

## Files

1. `worker.rules.yml`: pick rules, statuses, limits, PR rules, engine and notifiers. Read from `FOREMAN_CONFIG` (this folder by default, `/state/config` in Docker). In Docker, setup writes it there, or it is copied from the image on first start.
2. `worker.config.yml`: repos, the Linear labels that route to each, `verify` commands per repo (for example `["npm ci", "npm run typecheck", "npm test"]`) with `verifyTimeoutMinutes`, excluded repos, git author. Verify commands come only from this file, never from the cloned repo.
3. `guidelines.md`: optional coding rules added to every agent run. `guidelines/<repo>.md` (for example `guidelines/web.md`) adds rules for one repo, after the global ones. The repo name is the `name` in `worker.config.yml`, and the folder is set by `repoGuidelinesDir`. Both are editable on the dashboard Rules page, and each run reads them fresh. The repo's own CLAUDE.md and AGENTS.md are passed in when the engine would not load them itself.
4. `.env`: keys and dashboard settings, written by setup. Keys saved on the dashboard are encrypted in the database and win over it. See [SETTINGS.md](SETTINGS.md#environment). A notifier with a missing secret is turned off with a log line instead of stopping the worker. `FOREMAN_OWNER` names this worker (defaults to the host name). `FOREMAN_STATE` is the state folder (default `.worker-state`).

## Database and journal

1. Everything Foreman records goes into one SQLite file, `foreman.db`, in the state folder: runs, the activity log, the journal, and agent questions. Only the kill switch stays a file (`control.json`).
2. The journal is the record of why. For each run it keeps:
   1. Understanding: what the agent thinks the problem is.
   2. Purpose: what the fix is for.
   3. Decisions: each choice the agent made, with the reason.
   4. Approvals: who opted the ticket in, every question and answer, and human PR reviews.
3. The agent writes understanding, purpose and decisions as it works, one JSON line each in `journal.jsonl` in its output folder. Foreman reads that file every second, checks each line, removes secrets and caps the size and count. The same three fields in `result.json` are a fallback, used only for the kinds the live file did not write.
4. Opt in: when a run starts, Foreman reads the ticket history in Linear and records who added the opt in label and who the ticket is assigned to. If the read fails, the journal says so and the run carries on.
5. PR reviews: approvals and change requests from people (not bots) are recorded once each when the watcher checks the PR.
6. Stop the dashboard and the worker before you copy or delete `foreman.db`.

## Questions and approvals

1. When the ticket is unclear, the agent ends with `status: "question"` and one question, either `clarify` or `approval` (sign off before a risky step), with up to six suggested answers.
2. Foreman posts the question as a Linear comment, records it, sends a notice, and moves the ticket back to the first pick status with the opt in label kept.
3. Answer it either way:
   1. Reply in a comment on the ticket. The first comment from a workspace member that is not from Foreman counts as the answer. Comments with no member behind them, such as synced threads, are ignored.
   2. Or answer on the dashboard under "Needs you". Approval questions get Approve and Reject. Foreman posts that answer to Linear on its next pass. When the work belongs in another service, "Assign to someone" assigns the ticket and posts your comment, and Foreman stops there. "Foreman takes it up" adds the repo to the run and starts again.
   3. When the whole fix belongs in another repo, approving (or replying on Linear) moves the run there instead. "Reply only" on the dashboard keeps it in the current repo. A reply never opens a repo that is not set up; pick that one on the dashboard.
4. The ticket is skipped until there is an answer. On the next pass after the answer, the agent starts again with every earlier question and answer in its prompt.
5. A Reject is a hard rule for the agent. A plain Linear reply to an approval question counts as an answer, not as an approval.
6. `limits.maxQuestionRounds` (3) caps the rounds per ticket. After that, the next question hands the ticket back to a human, the same way a blocked run does.
7. Review fix runs never ask. They finish as done or blocked.
8. A question is not a failure, so it does not count toward `haltAfterFailures`, and claims made before the last answer do not count toward `maxAttempts`.

## Engines and notifiers

1. Engines: `claude-code` (default). It runs headless with stream JSON output, a budget cap, a tool allowlist, only the MCP servers you set up on the settings page, an optional `fallbackModel`, and a stall timeout (`stallMinutes` with no output stops the run).
2. Bare mode (`engines.claude-code.bare`): `auto` uses bare mode when `ANTHROPIC_API_KEY` is set, which skips local hooks, plugins and settings. Without the key it uses your Claude login and the project settings. `always` and `never` force it.
3. Any other engine runs from `engines.<name>.command`. The prompt goes on stdin, and `{outDir}` is the only placeholder. The example rules set `codex` to `codex exec --sandbox workspace-write -`. Command engines report no cost, so only the run cap and time limits apply.
4. Cross review (`crossReview` in `worker.rules.yml`, off by default): after the change is made and checked, a second tool reads the ticket and the diff and returns findings as JSON. `reviewer` is `agy` (Antigravity CLI, the default) or `gemini`. The agent fixes the real ones and rejects the rest with a reason, then the reviewer looks again. `fixRounds` caps the loop (default 1). Findings still open make the PR a draft and are listed under "Cross review". If the reviewer fails, the PR still opens with a note. Any file the reviewer changes is thrown away. `agy` is not in the Docker image. Its prompt goes in as an argument, so keep `maxDiffChars` at 100000 or less. The reviewer's calls are not counted in the cost caps.
5. Notifiers: `slack`, `email`, `linear-comment`. List them under `notifiers`. Slack and email also turn on when their keys are set.

## Safety

1. Docker is the safer place for live runs. The agent can run code from your repos, so directly on your computer it can read anything your user can, including `.env` and SSH keys.
2. The real backstop is the GitHub token: limit it to the repos Foreman may touch, and protect your main branches so it can open PRs but never push to them or merge.
3. This lowers the risk but does not remove it. Read [SECURITY.md](../SECURITY.md).

## Who and what is trusted

1. **You and your config.** `worker.config.yml`, `worker.rules.yml`, guidelines and dashboard actions are followed.
2. **Ticket, comment and review text** is untrusted. Prompt tags inside it are escaped so it cannot close or open a prompt block (`src/fence.ts`).
3. **Review talk on a PR** (`src/trust.ts`). Review bots are kept. In a private repo, every person is trusted. In a public repo, only people with write access are. PRs from forks are ignored.
4. **The agent's access** has four levels (`src/engine/access.ts`):
   1. `build`: the default. It edits files, and repo hooks run.
   2. `report`: edits files, but no notebook edits and no git `--output` or `--no-index`.
   3. `inspect`: cannot edit or write files, fetch or search the web, or start sub agents.
   4. `read`: as `inspect`, and no shell.
5. **Repo hooks** run only at the `build` level. At every level the agent's file tools are denied Foreman's database, config and control files, `.env` files in the working folder and `/proc`.
6. **Environment** (`src/engine/env.ts`). Agents and repo commands get a short list of variables. Linear, GitHub, Slack and email secrets are not on it. The agent does get the key for its own model. Staging tests get the logins and `staging.secrets` you allow.
7. **Git** (`src/git-remote.ts`). Before a network call, repo config and hooks that the agent could have changed are reset. The token is passed for that call only and is not saved in the repo.
8. **Files read back** from agent and repo folders must be plain files inside that folder, not links out of it (`src/safe-read.ts`).

## Supervisor

A watcher in the daemon checks live runs every `supervisor.checkSeconds` (20).

1. `supervisor.mode`: `stop` (default) stops a run that breaks a hard rule or keeps repeating itself. One that repeats itself or is on the wrong path is started again once (see [Starting over](#starting-over)). `watch` only flags. `off` turns it off. It reacts after a step, not before it.
2. A stop during the staging test before a PR ends only that test. The finished work is kept, the tester's files are removed, and the PR says it was not checked on staging. A stop from the dashboard still ends the run.
3. Code checks: the same call repeated (`repeatWarn` 3, `repeatStop` 5), going round the same steps (`cycleRepeats` 3), and many calls with no file change (`callsWithoutEdit` 40).
4. `judge`: a small model (`haiku`) reads recent steps. In `stop` mode it can stop a run when it is confident enough (`minConfidence` 0.9). Caps: `maxPerRun` 20, `maxPerDay` 250.
5. `review`: after a run ends, a model (`sonnet`) reads it and writes a verdict, problems and up to 3 lessons. Caps: `maxPerDay` 20, `budgetUsd` 0.5 per review.

Findings show on the run page with **Valid** and **False alarm** buttons. New lessons wait under **Needs you** and on the **Analyzer** page. **Use in future runs** adds a lesson to later prompts. **Dismiss** drops it. The Rules page lists lessons in use.

## Dependencies and heavy jobs

1. **One shared copy.** Each set of packages (same `package.json` and lockfile) is stored once under `deps-store` in the state folder. A ticket folder gets hard links to it.
2. **Shared files are read only.** Package managers replace files instead of editing them, so an agent that adds a package changes only its own folder. If the packages no longer match the stored copy, Foreman links the folder again on the next run.
3. **Not shared:** repos with no lockfile, workspaces, local `file:`, `link:`, `portal:` or `workspace:` packages, or their own install scripts. They install as before.
4. **Clean up.** When no ticket is running, each pass moves idle pool folders onto the shared copy. This installs at most once per set of packages. A stored copy nobody uses is removed after 7 days.
5. **Type check cache.** `tsc` with `--noEmit` (or `noEmit` in the project file) remembers its last result in `node_modules/.cache/foreman`. Commands that write files are never changed.
6. **One heavy job at a time.** `tsc`, `vitest`, `jest` and the start of the local staging server take turns across all tickets. A job waits at most 30 seconds, then runs anyway. A killed job frees its turn at once. This works on Linux only. On a Mac the tools run as usual.
7. The small wrappers live in `src/tool-wrappers` and are placed over the real entry files in each ticket folder by `src/heavy.ts`.

## Dashboard and kill switch

1. The dashboard opens on **Today**:
   1. "Needs you": questions, outbound messages, PRs, failed runs, held work, waiting lessons and other things waiting on you. It starts on **Mine**: tickets assigned to the person whose Linear key Foreman uses. **Everyone** shows the rest too. A ticket whose owner is not known always shows. Owners are read from Linear at each PR check.
   2. "Running now": each live run and its current step.
   3. "Last 14 days": tickets merged, cost per merged ticket, time to merge and rework, next to the 14 days before. Days are UTC.
   4. "Where every ticket is": one board from Queued to Merged.
   5. Cmd+K or Ctrl+K jumps to a ticket, page or action from anywhere.
   6. **Analytics** has the figures for 7, 14, 30 or 90 days or all time, for one repo or all:
      1. Review comments: counts by severity, reviewer, repo, category and file.
      2. GitHub: review verdicts, PR times and size, and every check with its pass rate.
      3. Agent: runs, spend by model and step, why fix rounds started, supervisor verdicts, tool errors and why runs failed.
      4. Process: start to merge, fix rounds per ticket, waiting times, questions and staging checks.
      5. Tickets: one sortable table with a CSV download.
      6. PR history is read from GitHub at the end of each pass, 12 PRs at a time, so it fills in over the first few passes. Open PRs refresh after 30 minutes. Merged and closed PRs are read once.
      7. The change from the period before shows only when Foreman has history for all of that period.
   7. **Runs** has every run with filters. The selected run starts with a "Next" line that says what happens next and who does it.
2. The buttons are view only when neither `FOREMAN_DB_KEY` nor `DASHBOARD_TOKEN` is set. The token is `DASHBOARD_TOKEN`, or `FOREMAN_DB_KEY` when that is not set.
3. **Stop all** halts the worker: running agents and their commands are killed, nothing more is pushed, their tickets go back to the first pick status, and no new run starts until you press **Resume**.
4. **Stop** on one run kills only that run, the same way.
5. The switch is the file `control.json` in the state folder, so it works without the page: the worker reads it every 2 seconds. If the file is broken, the worker treats it as halted.
6. The page listens on 127.0.0.1 by default and refuses cross-site calls and unknown host names. On 127.0.0.1, reading needs no token. When it listens beyond that, it needs a token of at least 16 characters and asks for it before showing anything.
7. In Docker, `docker-compose.yml` sets `DASHBOARD_HOST=0.0.0.0` and publishes the port to localhost only. From another machine, use an SSH tunnel to that port.
8. The page asks for news every 3 seconds. When nothing changed the server answers with an empty 304 and the page redraws only its clocks, with a full redraw every 15 seconds. A changed database, state file or rule book is sent on the next check.
9. The Docker image compiles the TypeScript at build time and runs plain Node, so no compiler stays in memory. After a source change, rebuild it: `docker compose up -d --build`.

## My tickets

The **My tickets** page lists every open Linear ticket assigned to you, from all teams. On your click, a read only agent reads each ticket, its comments and the code, then groups it:

1. **Ready to start**: nothing starts until you press **Approve and start**. The plan and your notes go to the run.
2. **Needs your answer**: answer a question or two and Foreman may be able to take it.
3. **Yours to do**: answers alone are not enough.
4. **Looks finished**: nothing seems left to do.
5. **Hand over**: the change is outside your repos (`myTicketRepos`, or all of `repos` when that is empty). A run also asks before it moves there.

Rules:

1. A Foreman verdict that names a repo outside that list is moved to **Hand over** by code (`settleVerdict` in `src/ticket-check.ts`).
2. Each check stops at $1. Two run at a time. The cost counts in the daily spend cap, but a check is not one of the daily runs. **Stop all** stops checks too.
3. Tickets that are running, in review, merged or ready to deploy are not checked by **Check tickets**.
4. A ticket whose title, description or labels change is marked as changed and must be checked again before approval. New comments do not mark it.
5. Approving answers at once and the start runs in the background. The page shows each step (`src/ticket-start.ts`). A ticket outside the pick status is moved to it first. If the start is refused, the old status is put back and the page says why.
6. Foreman starts only tickets of `pick.team`. Tickets of other teams are checked but cannot be started.
7. The check says why it is sure or unsure and what it needs. Your answers are kept in `ticket_checks.answers`, sent with the next check and with the run, and never posted to Linear.
8. **Hand over** suggests a person from their recent Linear tickets, only when the name matches exactly one active user. **Assign** posts the comment first, then changes the assignee (`src/ticket-people.ts`). If assigning fails, the ticket stays in your list and the same comment is not posted twice.
9. Linear creates, such as a comment, are never sent again after a dropped connection. Reads and updates are.
10. The reason a start failed is kept in memory (`src/start-problems.ts`), so a restart clears it.
11. Search looks at the ID, title, status, labels, the agent's summary and the repos. Every word must match. Enter opens the first result.
12. **Ticket details** shows the Linear description and comments. They are read from Linear only when it is open (`GET /api/my-tickets/<ID>/details`). Images are shown as links.

## Adding a repo

**Add repo** on the Architecture page lists the GitHub repos of the owners already in `worker.config.yml`. Adding one saves it in `manual-repos.json` in the state folder. Foreman can then pick it for tickets too. Repos under `excludedRepos` cannot be added here.

## Old context on the Architecture page

1. Architecture, then **Old context**, takes text files for one repo or for all repos. Limits: 256 KB a file, 640 KB a repo including shared files.
2. Exact copies, files that look like they hold a secret, and files that are not plain text (PDF, Word) are refused with the reason.
3. **Check and map** runs the mapping job with those files. Each claim is checked against the code, and the code wins. Facts are kept once. Useful points the code cannot confirm go to `context.md`, which ticket agents can read.
4. The page then lists what was wrong, what was merged and what could not be checked. The mapping agent writes this list.
5. Files are used only by a job started from the dashboard or by a repo's first map, never by an automatic refresh. Two jobs run at a time. Each is capped by `maps.costCapUsd`.
6. Removing a file does not remove facts already merged into the map.

## Guardrails

Set under `guardrails` in `worker.rules.yml`. The caps are checked before a ticket is claimed, so a blocked run uses no attempt.

1. `dailyCostCapUsd` (25): no new run once today's spend reaches it. A run already going can pass it by up to `limits.costCapUsd`.
2. `maxRunsPerDay` (10): no new run after this many today, review fix rounds included.
3. `haltAfterFailures` (3): after this many failed runs in a row the worker halts itself and sends a "halted" notice. Runs you stopped do not count. 0 turns it off.
4. `maxFilesChanged` (40) and `maxLinesChanged` (2000): a bigger change is not pushed and the ticket goes back with the reason.
5. `blockedPaths`: a change that touches any of these globs is never pushed. Defaults: `.github/**`, `**/.env`, `**/.env.*`, `**/*.pem`, `**/*.key`, `**/id_rsa*`, `.husky/**`.
6. `protectedBranches` (default main, master, dev): the worker refuses to push to these, to main, master, dev, develop and trunk, and to `pr.baseBranch`.

Limits:

1. Caps are counted per machine, from its own state folder. Two workers each get their own caps.
2. The day resets at midnight UTC.
3. The daily caps, `haltAfterFailures` and `limits.maxConcurrentRuns` always come from the global rules, even when a ticket has its own rules.
4. Work a cap holds back shows on Today as "On hold" with the reason, and clears when it starts.
5. Command engines report no cost, so only the run cap and time limits apply to them.
6. These checks live in the worker. Branch protection and a narrow GitHub token are still the real backstop.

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
