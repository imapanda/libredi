# mcp service. Build from the repository root, because the workspace packages are shared:
#   docker build --file services/mcp/Dockerfile --tag libredi/mcp .

FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS build
WORKDIR /repo
# Node.js 26 no longer ships Corepack: install the pnpm version pinned in package.json.
RUN npm install --global pnpm@12.15.0

# Dependencies first, so that a source change does not reinstall them.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/service-kit/package.json packages/service-kit/
COPY packages/contracts/package.json packages/contracts/
COPY packages/api-client/package.json packages/api-client/
COPY packages/mcp-text/package.json packages/mcp-text/
COPY services/mcp/package.json services/mcp/
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --filter @libredi/mcp...

COPY tsconfig.base.json ./
COPY contracts contracts
COPY packages/service-kit packages/service-kit
COPY packages/contracts packages/contracts
COPY packages/api-client packages/api-client
COPY packages/mcp-text packages/mcp-text
COPY services/mcp services/mcp
RUN pnpm --filter @libredi/mcp build

FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS runtime
LABEL org.opencontainers.image.title="libredi-mcp" \
      org.opencontainers.image.description="Libredi mcp service" \
      org.opencontainers.image.source="https://github.com/imapanda/libredi" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
# The image of Node.js lags behind Alpine's security fixes (OpenSSL, zlib...): take them now. The
# service runs `node` and nothing else, so npm, whose bundled packages the scans flag, goes.
RUN apk upgrade --no-cache && \
    rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx
ENV NODE_ENV=production PORT=8080
WORKDIR /app
COPY --from=build /repo/services/mcp/dist ./dist
# The licences of the npm packages in the bundle, which they ask to go with every copy.
COPY --from=build /repo/services/mcp/dist/THIRD_PARTY_LICENSES.txt /licenses/
# What read_reference gives, where src/reference.ts looks for it from the bundle: at the root.
COPY docs/mapping-reference.md /docs/mapping-reference.md
COPY contracts/canonical /contracts/canonical
USER node
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD ["node", "dist/main.js", "healthcheck"]
CMD ["node", "--enable-source-maps", "dist/main.js"]
