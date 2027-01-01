# syntax=docker/dockerfile:1
#
# web service: the console, built into static files and served by a small Node.js server on the
# service kit (health, graceful shutdown), like the other services. Build from the repository
# root, because the workspace packages are shared:
#   docker build --file services/web/Dockerfile --tag libredi/web .

FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS build
WORKDIR /repo
# Node.js 26 no longer ships Corepack: install the pnpm version pinned in package.json.
RUN npm install --global pnpm@12.15.0

# Dependencies first, so that a source change does not reinstall them.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/contracts/package.json packages/contracts/
COPY packages/api-client/package.json packages/api-client/
COPY packages/service-kit/package.json packages/service-kit/
COPY packages/mapping/package.json packages/mapping/
COPY packages/edifact/package.json packages/edifact/
COPY services/web/package.json services/web/
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --filter @libredi/web...

COPY tsconfig.base.json ./
COPY packages/contracts packages/contracts
COPY packages/api-client packages/api-client
COPY packages/service-kit packages/service-kit
COPY packages/mapping packages/mapping
COPY packages/edifact packages/edifact
COPY services/web services/web
RUN pnpm --filter @libredi/web build

FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS runtime
LABEL org.opencontainers.image.title="libredi-web" \
      org.opencontainers.image.description="Libredi web console" \
      org.opencontainers.image.source="https://github.com/imapanda/libredi" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
# The image of Node.js lags behind Alpine's security fixes (OpenSSL, zlib...): take them now. The
# service runs `node` and nothing else, so npm, whose bundled packages the scans flag, goes.
RUN apk upgrade --no-cache && \
    rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx
ENV NODE_ENV=production PORT=8080
WORKDIR /app
COPY --from=build /repo/services/web/dist-server/main.js /repo/services/web/dist-server/main.js.map ./
COPY --from=build /repo/services/web/dist ./public
# The licences of the npm packages in the bundles, which they ask to go with every copy. The console
# serves them too, as browsers download its bundle.
COPY --from=build /repo/services/web/dist/THIRD_PARTY_LICENSES.txt /licenses/
USER node
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD ["node", "main.js", "healthcheck"]
CMD ["node", "--enable-source-maps", "main.js"]
