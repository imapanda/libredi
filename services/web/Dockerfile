# syntax=docker/dockerfile:1
#
# web service: the console, built into static files and served by Caddy (the image the proxy
# already uses). Build from the repository root, because the workspace packages are shared:
#   docker build --file services/web/Dockerfile --tag libredi/web .

FROM node:26.13.1-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5 AS build
WORKDIR /repo
# Node.js 26 no longer ships Corepack: install the pnpm version pinned in package.json.
RUN npm install --global pnpm@12.15.0

# Dependencies first, so that a source change does not reinstall them.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/contracts/package.json packages/contracts/
COPY packages/api-client/package.json packages/api-client/
COPY services/web/package.json services/web/
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --filter @libredi/web...

COPY tsconfig.base.json ./
COPY packages/contracts packages/contracts
COPY packages/api-client packages/api-client
COPY services/web services/web
RUN pnpm --filter @libredi/web build

FROM caddy:2.11.7-alpine@sha256:e70b164da81ef698b3ad19af799ea6086ce6d9e48ed4079eb9fe26f6fbf14ee5 AS runtime
LABEL org.opencontainers.image.title="libredi-web" \
      org.opencontainers.image.description="Libredi web console" \
      org.opencontainers.image.source="https://github.com/imapanda/libredi" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
ENV PORT=8080
COPY services/web/caddy/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /repo/services/web/dist /srv/console
# The image gives caddy the file capability to bind ports below 1024. The console listens on 8080,
# and a file capability cannot be granted once every capability is dropped with no-new-privileges
# (exec fails with "Operation not permitted"): a plain copy of the binary carries none.
RUN cp /usr/bin/caddy /usr/bin/caddy.copy && mv /usr/bin/caddy.copy /usr/bin/caddy
# Any unprivileged user: Caddy only reads its configuration and the files, and persists nothing.
USER 65532:65532
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD ["wget", "--quiet", "--spider", "http://127.0.0.1:8080/healthz"]
CMD ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
