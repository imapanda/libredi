# syntax=docker/dockerfile:1
#
# connectors service (Go). Build from its own directory:
#   docker build --tag libredi/connectors services/connectors

FROM golang:1.27.5-alpine@sha256:8a75a689dd0c842764e6df05ff6d8a06fd2c2824f3668352f747bef28e6b39fa AS build
WORKDIR /src
COPY go.mod go.sum* ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY . .
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/connectors ./cmd/connectors
# The licences of the modules linked into it, which they ask to go with every copy.
RUN --mount=type=cache,target=/go/pkg/mod \
    ./third-party-licences.sh /out/connectors > /out/THIRD_PARTY_LICENSES.txt

# No shell, no package manager: only the static binary and CA certificates.
FROM gcr.io/distroless/static-debian13:nonroot@sha256:8ce6dd87e9823c5b48dcfb2c8604714ccb351ce59607327bcc4957448da279b5
LABEL org.opencontainers.image.title="libredi-connectors" \
      org.opencontainers.image.description="Libredi connectors service" \
      org.opencontainers.image.source="https://github.com/imapanda/libredi" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
ENV PORT=8080
COPY --from=build /out/connectors /connectors
COPY --from=build /out/THIRD_PARTY_LICENSES.txt /licenses/
USER 65532:65532
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD ["/connectors", "healthcheck"]
ENTRYPOINT ["/connectors"]
