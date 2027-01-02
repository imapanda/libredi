# translator service. Build from the repository root, because the workspace packages are shared:
#   docker build --file services/translator/Dockerfile --tag libredi/translator .

FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS build
WORKDIR /repo
# Node.js 26 no longer ships Corepack: install the pnpm version pinned in package.json.
RUN npm install --global pnpm@12.15.0

# Dependencies first, so that a source change does not reinstall them.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/archive/package.json packages/archive/
COPY packages/contracts/package.json packages/contracts/
COPY packages/mapping/package.json packages/mapping/
COPY packages/service-kit/package.json packages/service-kit/
COPY services/translator/package.json services/translator/
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --filter @libredi/translator...

COPY tsconfig.base.json ./
COPY packages/archive packages/archive
COPY packages/contracts packages/contracts
COPY packages/mapping packages/mapping
COPY packages/service-kit packages/service-kit
COPY services/translator services/translator
RUN pnpm --filter @libredi/translator build

FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS runtime
LABEL org.opencontainers.image.title="libredi-translator" \
      org.opencontainers.image.description="Libredi translator service" \
      org.opencontainers.image.source="https://github.com/imapanda/libredi" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
# The image of Node.js lags behind Alpine's security fixes (OpenSSL, zlib...): take them now. The
# service runs `node` and nothing else, so npm, whose bundled packages the scans flag, goes.
RUN apk upgrade --no-cache && \
    rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx
ENV NODE_ENV=production PORT=8080
WORKDIR /app
COPY --from=build /repo/services/translator/dist ./dist
# The licences of the npm packages in the bundle, which they ask to go with every copy.
COPY --from=build /repo/services/translator/dist/THIRD_PARTY_LICENSES.txt /licenses/
USER node
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD ["node", "dist/main.js", "healthcheck"]
CMD ["node", "--enable-source-maps", "dist/main.js"]
