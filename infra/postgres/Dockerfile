# syntax=docker/dockerfile:1
#
# PostgreSQL with the pgmq job queue (https://github.com/pgmq/pgmq, PostgreSQL licence),
# installed from its SQL file so that it works on any PostgreSQL, with no extension to
# compile. The file runs once, when the data directory is first created.
#
# To upgrade pgmq: change the tag in the URL and the checksum (sha256sum of the file),
# and read https://github.com/pgmq/pgmq/blob/main/UPDATING.md. The unversioned SQL
# install only supports a fresh database, so an existing one needs the upgrade scripts.

FROM postgres:18.7-alpine@sha256:0115267ab5a509022df9319c77be365cef335adb71556c75f60f5360ee247e71
LABEL org.opencontainers.image.title="libredi-postgres" \
      org.opencontainers.image.description="PostgreSQL with the pgmq job queue, for Libredi" \
      org.opencontainers.image.source="https://github.com/imapanda/libredi" \
      org.opencontainers.image.licenses="PostgreSQL"
# The base image lags behind Alpine's security fixes (libcurl, krb5, OpenSSL, zlib...): take them now.
RUN apk upgrade --no-cache
# age (https://age-encryption.org, BSD-3-Clause) encrypts the backups to public keys: the scripts of
# docs/backup.md run it from this image, in a container with no network, so the operator installs
# nothing and the version is the one tested. 1.3 and its security fixes only.
RUN apk add --no-cache 'age~1.3'
ADD --checksum=sha256:e861fcbd8c602df70a00eb9d230b1a2f591860a2230b9a6084172e3eff463642 \
    --chmod=0644 \
    https://raw.githubusercontent.com/pgmq/pgmq/v1.13.1/pgmq-extension/sql/pgmq.sql \
    /docker-entrypoint-initdb.d/10-pgmq.sql
# Database and role of the sftp-gateway (SFTPGo), created only when SFTPGO_DB_PASSWORD is set.
COPY --chmod=0755 20-sftpgo.sh /docker-entrypoint-initdb.d/20-sftpgo.sh
