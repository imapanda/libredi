# The OpenSSL side of the tests: openssl, curl, and Python for the capture server and the
# slow proxy.
FROM alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
RUN apk add --no-cache openssl curl python3 coreutils
COPY capture.py slowproxy.py cmszlib.py smimesplit.py /usr/local/bin/
