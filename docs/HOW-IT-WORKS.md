# How Foreman works

One ticket, from start to merge.

```mermaid
flowchart LR
  A[Ticket] --> B[Claim]
  B --> C[Build]
  C --> D[Check]
  D --> E[Pull request]
  E --> F[You merge]
  C -. unclear .-> Q[Ask you]
  Q -. answer .-> C
  D -. fails .-> C
  E -. problem found .-> X[Fix]
  X -.-> E
```

## The six steps

**1. Ticket.** You press **Start run**, or let Foreman pick tickets that match your rules: team, status, label, size. The ticket's labels decide the repo. With no repo label, a model suggests one.

**2. Claim.** It checks that nobody else has an open Foreman pull request for the ticket, moves the ticket to "in progress" in Linear and leaves a comment.

**3. Build.** The agent gets a fresh copy of your base branch in its own folder and a new branch. It writes down what it understood and why it chose each step, so you can read that later on the run's page.

**4. Check.** Foreman runs your own commands, such as `npm test`. If one fails, the agent gets the output and tries again. A second agent then goes through the change and marks each thing the ticket asked for as met, not met or not tested.

**5. Pull request.** It opens the pull request and moves the ticket on. From then on it keeps an eye on it. Review comments, failed CI checks and merge conflicts each start a fix, up to a limit you set.

**6. You merge.** The dashboard says when there is nothing left to fix. The last step is always yours.

## When it is not sure

It asks instead of guessing. The question shows up under **Needs you** on the dashboard and as a comment in Linear. Answer in either place and it starts again with your answer.

When the fix belongs in another service, the dashboard gives you two more buttons. **Assign to someone** hands the ticket to a teammate with a comment Foreman drafted. **Foreman takes it up** adds that repo to the run and carries on.

When the whole fix belongs in another repo, it depends whose repo that is:

1. **One of yours.** Foreman moves there by itself, once per run. Before a second move it asks.
2. **Someone else's.** Foreman asks first. It says who worked there lately, so you know who to assign. If the change is small, it offers to do it for you.

Your repos are the ones in `myTicketRepos`. Leave that empty and every repo you set up counts as yours.

If it still cannot finish, it hands the ticket back with a comment that says why.

## When your team runs more than one

Each Foreman works only on the pull requests it opened, or that your GitHub account opened. It looks at a teammate's but never comments on them or pushes to them. It also refuses to start a ticket a teammate already has in progress.

## What keeps it in line

1. **Limits** on money, runs and size. A change that touches too many files or lines is never pushed.
2. **Blocked paths.** Changes to CI workflows, `.env` files and private keys are never pushed.
3. **A supervisor** that watches live runs and stops one that repeats itself or breaks a hard rule.
4. **It starts over instead of patching a patch.** When the approach is wrong, Foreman throws that version away and builds the ticket again, once per pull request. If the second version goes wrong too, it stops and asks you.
5. **It reads the whole change itself before saying "ready".** A clean bot review is not enough.
6. **Stop all**, which ends every run at once.

These lower the risk. They do not remove it. The real safety net is a narrow GitHub token and a protected main branch: see [Setup](SETUP.md#github-token).

## Where it keeps things

Runs, questions, decisions and saved keys live in one SQLite file on your machine. Keys saved on the dashboard are encrypted. Questions and pull request notes are also in Linear and GitHub.

Want every rule and number? Read [Inside Foreman](INTERNALS.md).
