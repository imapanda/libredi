# The OpenSSL side of the tests: openssl, curl, and Python for the scripts that drive openssl, the
# servers that take what the gateway sends and the slow proxy.
FROM alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
RUN apk add --no-cache openssl curl python3 coreutils
COPY --chmod=755 *.py /usr/local/bin/
