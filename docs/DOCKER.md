# Docker

This is the safer way to run Foreman. The agent works inside a container, so it cannot read the rest of your computer. You need Docker with Compose 2.24 or newer, and no Node.

## Start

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

## Linux

On Linux the container writes into your clone as user id 1000. If `id -u` prints something else, run `sudo chown -R 1000:1000 .` before setup and `sudo chown -R "$(id -u):$(id -g)" .` after it.

## Good to know

1. After you change `.env` or `worker.config.yml`: `docker compose up -d --force-recreate`.
2. After you update the code: `docker compose up -d --build`.
3. `worker.config.yml` is mounted read-only from your clone. The rules and guidelines live in the `/state` volume. Change them on the dashboard **Rules** page.
4. `docker compose down -v` deletes that volume, with your rules, saved keys and history.
5. The port is published on your computer only. Set `FOREMAN_PORT` in `.env` to change it.
6. **Never push the image to a public registry.** A build copies your `worker.config.yml` into it, and `worker.rules.yml` if it is in the clone.
7. Codex is left out of the image unless you build with `docker compose build --build-arg CODEX_VERSION=<version>`.

## Without Compose

Run `npm run setup` on this computer first (needs Node), and put `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` in `.env`. Then:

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
