# Foreman

**Give it a Linear ticket. Get back a pull request.**

![Foreman takes a ticket, asks one question, opens a pull request and waits for a person to merge it](docs/media/ticket-to-merge.gif)

Foreman runs Claude Code on your tickets, on your own computer or in Docker. It reads the code, makes the change, runs your checks and opens the pull request. If a reviewer or CI finds a problem, it goes back and fixes it.

You merge. Foreman never does.

## Start in three commands

You need git, Node 24 or newer, [Claude Code](https://www.npmjs.com/package/@anthropic-ai/claude-code) signed in, a Linear account and a GitHub account.

```sh
git clone https://github.com/Sahilnenwani/forman.git && cd forman
npm ci
npm start
```

The first start walks you through setup, then prints a link to your dashboard.

![Setup in the terminal: Linear, GitHub, Claude, repos and tickets, one after the other](docs/media/setup.gif)

### Or use Docker

This is the safer way, and it needs no Node. Have a token from `claude setup-token` or an Anthropic API key ready, get the code with the first line above, then:

```sh
docker compose run --rm setup
docker compose up -d
```

Open http://127.0.0.1:4318 and unlock it with `DASHBOARD_TOKEN` from the `.env` file. More in [Docker](docs/DOCKER.md).

## Your first ticket

1. On GitHub, protect your main branch: require a pull request with an approval.
2. Press **Start run** and pick something small.
3. Answer if it asks you something.
4. Review the pull request and merge it.

Want to look before you try? `npm run dry-run` lists the tickets it would take and changes nothing.

## Not sure which ticket to give it?

Open **My tickets**. An agent reads each ticket next to your code and changes nothing. Then it tells you which ones Foreman can finish, which need an answer from you, and which look done already.

![My tickets: six tickets are checked, sorted into groups, and one is approved](docs/media/my-tickets.gif)

## Make it yours

![Rules: coding standards are added, a label is chosen, auto run is turned on, and a ticket with that label starts by itself](docs/media/rules.gif)

You do all of this on the dashboard, under **Rules** and **Settings**.

1. **Coding standards.** Write them once for every repo, or for a single repo. The agent gets them on every run.
2. **Which tickets.** Pick a team, a status and a label, such as `foreman`. Say how big a ticket may be.
3. **Limits.** Set the cost, the time, how many files may change, and which paths are off limits.
4. **Models.** Choose one for planning, one for writing the code and one for the small jobs.
5. **Auto run.** It stays off unless you turn it on. Then Foreman looks for new tickets every 10 minutes. Add your label to a ticket in Linear, and work starts.

Want to see every page? [Take the tour](docs/TOUR.md): nine short clips.

## You stay in charge

1. **Only you merge.** Foreman refuses to push to `main`, `master`, `dev`, `develop`, `trunk` or your base branch.
2. **It has a budget.** A run stops at $5. No new run starts after $25 or 10 runs in a day. You can change all three.
3. **It knows when to quit.** After three failed runs in a row it halts itself.
4. **Stop all** ends every run at once. Nothing more is pushed.

Foreman runs an AI agent and your repos' code with your keys. Without Docker, that agent can read whatever you can read. Please read [SECURITY.md](SECURITY.md) before you point it at anything that matters.

## Read more

| Page | What is in it |
| --- | --- |
| [Dashboard tour](docs/TOUR.md) | A short clip of every page |
| [How it works](docs/HOW-IT-WORKS.md) | One ticket, from start to merge, in two minutes |
| [Setup](docs/SETUP.md) | Every step, the GitHub token, stopping a run |
| [Docker](docs/DOCKER.md) | Updating, volumes, plain `docker run` |
| [Settings](docs/SETTINGS.md) | Every setting, command and key |
| [Troubleshooting](docs/TROUBLESHOOTING.md) | The message you see, and what fixes it |
| [Inside Foreman](docs/INTERNALS.md) | The full rules, and how to work on the code |

The clips show the real dashboard and setup with a made-up shop. The agent's work in them is scripted and the waits are shortened. A real ticket takes longer.

**Licence:** not chosen yet. Until a `LICENSE` file is added, all rights are reserved. Third-party parts keep the licences in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
