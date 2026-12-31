FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npx tsc -p tsconfig.build.json

FROM node:24-slim
ARG CLAUDE_CODE_VERSION=2.1.358
ARG CODEX_VERSION=""
ARG TSX_VERSION=4.23.15
ENV DISABLE_AUTOUPDATER=1
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates python3 python3-pip \
  && rm -rf /var/lib/apt/lists/* \
  && npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "tsx@${TSX_VERSION}" \
  && if [ -n "$CODEX_VERSION" ]; then npm install -g "@openai/codex@${CODEX_VERSION}"; fi
ARG PLAYWRIGHT_VERSION=1.65.1
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
ENV FOREMAN_PLAYWRIGHT_MODULES=/opt/foreman-playwright/node_modules
RUN DEBIAN_FRONTEND=noninteractive npx --yes "playwright@${PLAYWRIGHT_VERSION}" install --with-deps chromium \
  && rm -rf /var/lib/apt/lists/* \
  && chmod -R a+rx /ms-playwright \
  && npm install --prefix /opt/foreman-playwright --no-audit --no-fund "playwright@${PLAYWRIGHT_VERSION}" \
  && chmod -R a+rX /opt/foreman-playwright
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .
COPY --from=build /app/src ./src
ENV FOREMAN_STATE=/state FOREMAN_CONFIG=/state/config FOREMAN_OWNER=foreman FOREMAN_RUN_IN=docker MALLOC_ARENA_MAX=2 DASHBOARD_PUBLIC_URL=http://127.0.0.1:4318
RUN mkdir -p /state && chown node:node /state \
  && install -o root -g root -m 0711 "$(command -v node)" /usr/local/bin/foreman-node
VOLUME /state
EXPOSE 4317
USER node
ENTRYPOINT ["sh", "-c", "exec foreman-node --max-semi-space-size=2 --optimize-for-size src/cli.js \"$@\"", "foreman"]
CMD ["run-once"]
