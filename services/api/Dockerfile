# api service. Build from the repository root, because the workspace packages are shared:
#   docker build --file services/api/Dockerfile --tag libredi/api .

FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS build
WORKDIR /repo
# Node.js 26 no longer ships Corepack: install the pnpm version pinned in package.json.
RUN npm install --global pnpm@12.15.0

# Dependencies first, so that a source change does not reinstall them.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/archive/package.json packages/archive/
COPY packages/db/package.json packages/db/
COPY packages/service-kit/package.json packages/service-kit/
COPY packages/contracts/package.json packages/contracts/
COPY packages/api-client/package.json packages/api-client/
COPY packages/mapping/package.json packages/mapping/
COPY packages/alerts/package.json packages/alerts/
COPY packages/edifact/package.json packages/edifact/
COPY packages/einvoice/package.json packages/einvoice/
COPY packages/registry/package.json packages/registry/
COPY packages/secrets/package.json packages/secrets/
COPY packages/erp-formats/package.json packages/erp-formats/
COPY packages/lifecycle/package.json packages/lifecycle/
COPY packages/queue/package.json packages/queue/
COPY services/worker/package.json services/worker/
COPY services/api/package.json services/api/
# The tests of the api run the translator, a development dependency: with its manifest in place, the
# workspace link of the lockfile points at a project that exists. Only the manifest, as the api
# build does not use its sources.
COPY services/translator/package.json services/translator/
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --filter @libredi/api...

COPY tsconfig.base.json ./
COPY packages/archive packages/archive
COPY packages/db packages/db
COPY packages/service-kit packages/service-kit
# The OpenAPI contract is bundled from its generated module; the registry package bundles the
# schemas of contracts/registry and contracts/overrides, which samples are checked against, and the
# e-invoice package those of the e-invoice format and of the canonical invoice.
COPY packages/contracts packages/contracts
COPY contracts/registry/registry.schema.json contracts/registry/
COPY contracts/overrides/overrides.schema.json contracts/overrides/
COPY contracts/canonical/v1/common.schema.json contracts/canonical/v1/invoice.schema.json contracts/canonical/v1/
COPY contracts/erp-formats/v1/common.schema.json contracts/erp-formats/v1/einvoice.schema.json contracts/erp-formats/v1/
COPY packages/mapping packages/mapping
COPY packages/alerts packages/alerts
COPY packages/edifact packages/edifact
COPY packages/einvoice packages/einvoice
COPY packages/registry packages/registry
COPY packages/secrets packages/secrets
# What the worker needs of a flow, which the promotion checks (#736): its reading of a flow is bundled
# with the api, with the schemas of the formats and of the jobs that it imports.
COPY contracts/erp-formats contracts/erp-formats
COPY contracts/jobs contracts/jobs
COPY packages/erp-formats packages/erp-formats
COPY packages/lifecycle packages/lifecycle
COPY packages/queue packages/queue
COPY services/worker services/worker
COPY services/api services/api
RUN pnpm --filter @libredi/api build

FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS runtime
LABEL org.opencontainers.image.title="libredi-api" \
      org.opencontainers.image.description="Libredi api service" \
      org.opencontainers.image.source="https://github.com/imapanda/libredi" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
# The image of Node.js lags behind Alpine's security fixes (OpenSSL, zlib...): take them now. The
# service runs `node` and nothing else, so npm, whose bundled packages the scans flag, goes.
RUN apk upgrade --no-cache && \
    rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx
ENV NODE_ENV=production PORT=8080
WORKDIR /app
COPY --from=build /repo/services/api/dist ./dist
# `node dist/migrate.js` applies them (the `migrate` service of compose.yaml): the bundle finds them
# in ../migrations, as the package's runner does.
COPY --from=build /repo/packages/db/migrations ./migrations
USER node
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD ["node", "dist/main.js", "healthcheck"]
CMD ["node", "--enable-source-maps", "dist/main.js"]
