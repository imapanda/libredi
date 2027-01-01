# syntax=docker/dockerfile:1
#
# PostgreSQL with the pgmq job queue (https://github.com/pgmq/pgmq, PostgreSQL licence),
# installed from its SQL file so that it works on any PostgreSQL, with no extension to
# compile. The file runs once, when the data directory is first created.
#
# To upgrade pgmq: change the tag in the two URLs and the checksums (sha256sum of each file),
# and read https://github.com/pgmq/pgmq/blob/main/UPDATING.md. The unversioned SQL
# install only supports a fresh database, so an existing one needs the upgrade scripts.

# age (https://age-encryption.org, BSD-3-Clause) encrypts the backups to public keys: the scripts of
# docs/backup.md run it from this image, in a container with no network, so the operator installs
# nothing and the version is the one tested. It is built here from its tagged module, checked by the
# Go checksum database, with the Go of the connectors (scripts/check-pins.sh): Alpine's package is
# built with the Go of its release, which lags behind Go's security fixes, and the image scan fails
# on them. 1.4 makes post-quantum keys by default, and warns when it encrypts to an older X25519 key
# (docs/backup.md).
FROM golang:1.27.5-alpine@sha256:8a75a689dd0c842764e6df05ff6d8a06fd2c2824f3668352f747bef28e6b39fa AS age
ENV CGO_ENABLED=0 GOFLAGS=-trimpath GOTOOLCHAIN=local
RUN go install filippo.io/age/cmd/age@v1.4.0 filippo.io/age/cmd/age-keygen@v1.4.0
# The licences of age and of the modules linked into it, which they ask to go with every copy.
COPY third-party-licences.sh /
RUN /third-party-licences.sh /go/bin/age /go/bin/age-keygen > /THIRD_PARTY_LICENSES.txt

FROM postgres:18.7-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5
LABEL org.opencontainers.image.title="libredi-postgres" \
      org.opencontainers.image.description="PostgreSQL with the pgmq job queue, for Libredi" \
      org.opencontainers.image.source="https://github.com/imapanda/libredi" \
      org.opencontainers.image.licenses="PostgreSQL"
# The base image lags behind Alpine's security fixes (libcurl, krb5, OpenSSL, zlib...): take them now.
RUN apk upgrade --no-cache
COPY --from=age /go/bin/age /go/bin/age-keygen /usr/local/bin/
COPY --from=age /THIRD_PARTY_LICENSES.txt /licenses/
ADD --checksum=sha256:e861fcbd8c602df70a00eb9d230b1a2f591860a2230b9a6084172e3eff463642 \
    --chmod=0644 \
    https://raw.githubusercontent.com/pgmq/pgmq/v1.13.1/pgmq-extension/sql/pgmq.sql \
    /docker-entrypoint-initdb.d/10-pgmq.sql
ADD --checksum=sha256:a3ce61e0031bdcad1024b1bf50ded2359602160f00e0cac8e509752273df6179 \
    --chmod=0644 https://raw.githubusercontent.com/pgmq/pgmq/v1.13.1/LICENSE /licenses/pgmq.txt
# Database and role of the sftp-gateway (SFTPGo), created only when SFTPGO_DB_PASSWORD is set.
COPY --chmod=0755 20-sftpgo.sh /docker-entrypoint-initdb.d/20-sftpgo.sh
