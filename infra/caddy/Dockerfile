# syntax=docker/dockerfile:1
#
# The reverse proxy: Caddy, built from its sources with the libraries at the versions of go.mod.
# Build from its own directory:
#   docker build --tag libredi/proxy infra/caddy
#
# Why not the image of Docker Hub: it holds the binary of a Caddy release, which has compiled in
# versions of libraries (golang.org/x/net, ...) that were fixed after the release, on an Alpine whose
# packages were fixed after the image. The proxy is the one container that faces the Internet, so it
# takes both fixes at once: go.mod names the versions of Caddy and of its libraries (Dependabot
# proposes the new ones), and the runtime stage runs `apk upgrade`. scripts/scan-image.sh checks the
# result in CI, on pull requests that touch this directory and every week.

FROM golang:1.27.5-alpine@sha256:8a75a689dd0c842764e6df05ff6d8a06fd2c2824f3668352f747bef28e6b39fa AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY main.go ./
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/caddy .
# The licences of the modules linked into it, which they ask to go with every copy.
COPY third-party-licences.sh ./
RUN --mount=type=cache,target=/go/pkg/mod \
    ./third-party-licences.sh /out/caddy > /out/THIRD_PARTY_LICENSES.txt

FROM alpine:3.25.1@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e
# CA certificates for the authority (ACME) and for the services behind it, mailcap for the types of
# files, libcap for setcap below. Upgraded first: the base image is older than the fixes.
RUN apk upgrade --no-cache && apk add --no-cache ca-certificates libcap mailcap
COPY --from=build /out/caddy /usr/bin/caddy
COPY --from=build /out/THIRD_PARTY_LICENSES.txt /licenses/
# compose.yaml runs both proxies without any capability: ports 80 and 443 are opened through
# net.ipv4.ip_unprivileged_port_start, a setting of their own network namespace. The file
# capability stays for a container that gives CAP_NET_BIND_SERVICE instead (as
# scripts/smoke-proxy-image.sh does); it is only "permitted", as on the image of Docker Hub, so the
# binary starts with `no-new-privileges` too. `caddy version` fails the build if it does not run.
RUN setcap cap_net_bind_service=+p /usr/bin/caddy && caddy version
# https://caddyserver.com/docs/conventions#file-locations
ENV XDG_CONFIG_HOME=/config \
    XDG_DATA_HOME=/data
RUN mkdir -p /config/caddy /data/caddy /etc/caddy && chmod 1777 /config/caddy /data/caddy
LABEL org.opencontainers.image.title="libredi-proxy" \
      org.opencontainers.image.description="Libredi reverse proxy: Caddy built from its sources" \
      org.opencontainers.image.source="https://github.com/imapanda/libredi" \
      org.opencontainers.image.licenses="AGPL-3.0-only AND Apache-2.0"
EXPOSE 80 443
CMD ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
