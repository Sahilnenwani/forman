# Troubleshooting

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
| `can push, but this token cannot read CI checks here` (a `note`) | Fine-grained token on a repo where checks are hidden from it | See [GitHub token](SETUP.md#github-token) |
| `linear statuses: missing:` or `linear labels: missing:` | Names in your files do not exist in Linear | Run setup, or create or change them |
| `claude auth: Claude Code is not signed in` | No login on this computer | Run `claude` and sign in |
| `no Claude login for Docker` | No token or key | Run `claude setup-token`, then run setup |
| `bare mode needs ANTHROPIC_API_KEY` | `engines.claude-code.bare` is `always` | Save the key, or set it to `auto` |
| `claude did not run` | Claude Code is not installed | `npm install -g @anthropic-ai/claude-code` |
| `disabled, missing` | A notifier has no secret | Add it under **Settings, Keys & Vault**, or remove the notifier |
| `Could not write ... Check that you are allowed to change files there` | Setup cannot write the clone | Fix the folder's owner. See the [Linux note](DOCKER.md#linux) |
| `the worker is halted (...)` | **Stop all**, or too many failures | Read the reason, then press **Resume** |
| `control.json could not be read` | Damaged stop switch file | Fix or delete `control.json` in the state folder, then **Resume** |
| `daily spend cap reached` or `daily run cap reached` | A daily limit | Wait for the next day (UTC), or raise it |
| `--manual needs --dashboard` | `daemon --manual` without the page | Add `--dashboard` |
| `before listening on` | The dashboard is open to the network with no token, or a short one | Set `DASHBOARD_TOKEN` with 16 characters or more |
| `Could not unlock with this link` | The link was used or is older than 10 minutes | Press **Unlock** and paste `DASHBOARD_TOKEN` |
