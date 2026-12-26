# A tour of the dashboard

One short clip for each page. Open yours with `npm start`.

1. [Today](#today)
2. [My tickets](#my-tickets)
3. [Runs](#runs)
4. [Activity](#activity)
5. [Analytics](#analytics)
6. [Analyzer](#analyzer)
7. [Architecture](#architecture)
8. [Rules](#rules)
9. [Settings](#settings)

## Today

Start here. It shows what needs you, what is running and what got merged. Answer a question on this page and the work goes on.

![Today: a question is answered, the ticket starts again, and a search opens an older ticket](media/today.gif)

## My tickets

Not sure what to hand over? An agent reads each ticket next to your code and says which ones Foreman can finish. You approve, it starts.

![My tickets: six tickets are checked, sorted into groups, and one is approved](media/my-tickets.gif)

## Runs

Everything about one ticket: each step, the test results, and what the agent decided and why. You can ask it a question about the change. **Ask** only reads. **Rework & push** changes the code.

![Runs: the steps of one ticket, a question to the agent, the check before merge and the final review](media/runs.gif)

## Activity

A live log you can search. The second tab holds every message Foreman sends to Linear, GitHub, Slack or email. If you make a kind of message wait for approval, you can edit it here before it goes out.

![Activity: new lines arrive in the log, then a waiting message is edited and sent](media/activity.gif)

## Analytics

What got merged, what each ticket cost, what reviewers found and where the time went. Download the ticket table as a CSV.

![Analytics: totals, review comments, checks, cost and a table of every ticket](media/analytics.gif)

## Analyzer

A supervisor watches live runs. When a run ends, a model reads it and notes what went wrong, up to 20 runs a day. Mistakes become lessons. A lesson is used only after you approve it.

![Analyzer: a lesson is approved, then the reviews of finished runs](media/analyzer.gif)

## Architecture

An agent reads a repo and writes a map of it: a diagram, the tables, the coding patterns and ideas to improve it. Attach old notes and it checks them against the code, merges what is right and lists what is wrong.

![Architecture: a repo's diagram, tables, patterns and suggestions, then old notes are checked against the code](media/architecture.gif)

## Rules

Your coding standards, which tickets to take and the limits. Press **Check** to see what will change before you save.

![Rules: coding standards are added, a label is chosen, auto run is turned on, and a ticket with that label starts by itself](media/rules.gif)

## Settings

Choose the models, what you get told about and which messages wait for your yes. Saved keys are encrypted. You can also add MCP servers and switch skills on or off.

![Settings: alerts, message approvals, the key vault, MCP servers and skills](media/settings.gif)

---

The clips show the real dashboard with a made-up shop. The agent's work in them is scripted and the waits are shortened.
