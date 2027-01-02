# worker service. Build from the repository root, because the workspace packages are shared:
#   docker build --file services/worker/Dockerfile --tag libredi/worker .

FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS build
WORKDIR /repo
# Node.js 26 no longer ships Corepack: install the pnpm version pinned in package.json.
RUN npm install --global pnpm@12.15.0

# Dependencies first, so that a source change does not reinstall them.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/alerts/package.json packages/alerts/
COPY packages/db/package.json packages/db/
COPY packages/archive/package.json packages/archive/
COPY packages/contracts/package.json packages/contracts/
COPY packages/edifact/package.json packages/edifact/
COPY packages/einvoice/package.json packages/einvoice/
COPY packages/erp-formats/package.json packages/erp-formats/
COPY packages/lifecycle/package.json packages/lifecycle/
COPY packages/mapping/package.json packages/mapping/
COPY packages/queue/package.json packages/queue/
COPY packages/registry/package.json packages/registry/
COPY packages/service-kit/package.json packages/service-kit/
COPY services/worker/package.json services/worker/
# A test of the worker runs the translator, a development dependency: with its manifest in place, the
# install finds the workspace package. Its code is not copied, and nothing of it is in the image.
COPY services/translator/package.json services/translator/
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --filter @libredi/worker...

COPY tsconfig.base.json ./
COPY contracts contracts
COPY packages/alerts packages/alerts
COPY packages/archive packages/archive
COPY packages/db packages/db
COPY packages/contracts packages/contracts
COPY packages/edifact packages/edifact
COPY packages/einvoice packages/einvoice
COPY packages/erp-formats packages/erp-formats
COPY packages/lifecycle packages/lifecycle
COPY packages/mapping packages/mapping
COPY packages/queue packages/queue
COPY packages/registry packages/registry
COPY packages/service-kit packages/service-kit
COPY services/worker services/worker
RUN pnpm --filter @libredi/worker build

FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS runtime
LABEL org.opencontainers.image.title="libredi-worker" \
      org.opencontainers.image.description="Libredi worker service" \
      org.opencontainers.image.source="https://github.com/imapanda/libredi" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
# The image of Node.js lags behind Alpine's security fixes (OpenSSL, zlib...): take them now. The
# service runs `node` and nothing else, so npm, whose bundled packages the scans flag, goes.
RUN apk upgrade --no-cache && \
    rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx
ENV NODE_ENV=production PORT=8080
WORKDIR /app
COPY --from=build /repo/services/worker/dist ./dist
# The licences of the npm packages in the bundle, which they ask to go with every copy.
COPY --from=build /repo/services/worker/dist/THIRD_PARTY_LICENSES.txt /licenses/
USER node
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD ["node", "dist/main.js", "healthcheck"]
CMD ["node", "--enable-source-maps", "dist/main.js"]
