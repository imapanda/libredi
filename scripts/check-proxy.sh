#!/bin/sh
# Checks the limits of the reverse proxy on its built image (#396), with the Caddyfiles of
# infra/caddy and stubs in place of the services (Caddy answering as api, mcp and web):
#   - requests per client address: 429 with Retry-After and a problem document, counted by the
#     address the trusted front gives, read from the right of X-Forwarded-For, the console's page
#     and files apart, with a page that tries again for who opens it in a browser;
#   - requests are still answered when a replica is stopped, and after requests that their clients
#     did not finish;
#   - the connections open at once, in all and per address: the next one is closed, and the health
#     check still passes;
#   - the largest bodies of /api, /mcp and the console: 413;
#   - the security headers, without overriding the console's own policy;
#   - slow clients cut off: headers, body, idle keep-alive connections;
#   - its access log: each request by client address, without its headers nor its query;
#   - with the `tls` profile, HSTS for a real domain and never for localhost, TLS 1.2 and 1.3 only
#     with modern ciphers, HTTP sent to HTTPS, no other name answered, and a certificate obtained
#     from an ACME authority over port 80, as from Let's Encrypt (Pebble, its test server).
# The limits are lowered with the variables of .env, so the checks take seconds. Needs docker,
# curl, jq, openssl and bash.
#
#   scripts/check-proxy.sh                        builds infra/caddy as libredi/proxy:check
#   PROXY_IMAGE=libredi/proxy:scan scripts/check-proxy.sh    with an image already built
set -eu

cd "$(dirname "$0")/.."

image="${PROXY_IMAGE:-libredi/proxy:check}"
pebble_image=ghcr.io/letsencrypt/pebble:2.10.3@sha256:0c81f05db371f436c97fb894bd6d2ab8fc9c8e2ce40f8bef8a8e15941bcd75ef
name="libredi-check-proxy-$$"
work=$(mktemp -d)

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    docker logs --tail 30 "$name-proxy" >&2 2>&1 || true
    docker logs --tail 30 "$name-tls" >&2 2>&1 || true
  fi
  docker rm --force "$name-proxy" "$name-tls" "$name-services" "$name-replica" "$name-mcp" \
    "$name-web" "$name-pebble" >/dev/null 2>&1 || true
  docker network rm "$name" >/dev/null 2>&1 || true
  rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

for tool in docker curl jq openssl bash timeout; do
  command -v "$tool" >/dev/null 2>&1 || fail "$tool is needed"
done

if [ -z "${PROXY_IMAGE:-}" ]; then
  docker build --quiet --tag "$image" infra/caddy >/dev/null
fi
# A network whose containers get no answer from outside: Caddy's automatic HTTPS must never ask a
# public authority for the certificate of a test, whatever the configuration says.
docker network create --opt com.docker.network.bridge.enable_ip_masquerade=false "$name" >/dev/null

# The services: api, with two replicas, reads the body of a request, then answers with the
# X-Forwarded-For it receives, and in Seen with what it is told of the name and the scheme, and mcp
# with JSON, neither with a policy of its own; web sends its own, as the console does
# (services/web/server/static.ts).
for replica in services replica; do
  docker run --detach --name "$name-$replica" --network "$name" --network-alias api \
    --entrypoint caddy "$image" respond --listen :8080 \
    --header 'Seen: [{http.request.header.X-Forwarded-Host}|{http.request.header.X-Forwarded-Proto}]' \
    '{http.request.header.X-Forwarded-For}{http.request.body}' >/dev/null
done
docker run --detach --name "$name-mcp" --network "$name" --network-alias mcp \
  --entrypoint caddy "$image" \
  respond --listen :8080 --header 'Content-Type: application/json' '{"service":"stub"}' >/dev/null
docker run --detach --name "$name-web" --network "$name" --network-alias web \
  --entrypoint caddy "$image" \
  respond --listen :8080 --header "Content-Security-Policy: default-src 'self'" 'console' >/dev/null

# The plain proxy as compose.yaml runs it, with low limits.
docker run --detach --name "$name-proxy" --network "$name" --network-alias proxy \
  --user 65532:65532 --sysctl net.ipv4.ip_unprivileged_port_start=0 --read-only \
  --tmpfs /data:noexec,nosuid,nodev,uid=65532,gid=65532,mode=0700 \
  --tmpfs /config:noexec,nosuid,nodev,uid=65532,gid=65532,mode=0700 \
  --cap-drop ALL --security-opt no-new-privileges:true --publish 127.0.0.1::80 \
  --env LIBREDI_PROXY_RATE_EVENTS=20 --env LIBREDI_PROXY_CONSOLE_RATE_EVENTS=20 \
  --env LIBREDI_PROXY_RATE_WINDOW=1m \
  --env LIBREDI_PROXY_HEADER_TIMEOUT=2s --env LIBREDI_PROXY_BODY_TIMEOUT=3s \
  --env LIBREDI_PROXY_IDLE_TIMEOUT=2s --env LIBREDI_PROXY_API_MAX_BODY=1KiB \
  --env LIBREDI_PROXY_CONNECTIONS=30 \
  --volume "$PWD/infra/caddy/Caddyfile:/etc/caddy/Caddyfile:ro" \
  --volume "$PWD/infra/caddy/server.caddy:/etc/caddy/server.caddy:ro" \
  --volume "$PWD/infra/caddy/routes.caddy:/etc/caddy/routes.caddy:ro" \
  "$image" >/dev/null
port=$(docker port "$name-proxy" 80/tcp | head -n 1 | sed 's/.*://')
base="http://127.0.0.1:$port"

for _ in $(seq 1 50); do
  curl --silent --output /dev/null --max-time 1 "$base/healthz" && break
  sleep 0.2
done

# Nothing at its start is an error (#737): an operator reads this log first.
docker logs "$name-proxy" >"$work/start" 2>&1
! grep '"level":"error"' "$work/start" >&2 || fail "the proxy logs an error when it starts (above)"

# status <curl arguments...>: the HTTP status of one request.
status() {
  curl --silent --output /dev/null --write-out '%{http_code}' --max-time 5 "$@"
}

# The headers, on the api and on the console.
curl --silent --dump-header "$work/api" --output /dev/null --max-time 5 "$base/api/healthz"
header() {
  tr -d '\r' <"$1" | grep -i "^$2: " | head -n 1 | sed 's/^[^:]*: //'
}
[ -z "$(header "$work/api" Server)" ] || fail "the proxy sends a Server header"
[ "$(header "$work/api" X-Content-Type-Options)" = nosniff ] || fail "no X-Content-Type-Options"
[ "$(header "$work/api" Referrer-Policy)" = no-referrer ] || fail "no Referrer-Policy"
[ "$(header "$work/api" X-Frame-Options)" = DENY ] || fail "no X-Frame-Options on the api"
[ "$(header "$work/api" Content-Security-Policy)" = "default-src 'none'; frame-ancestors 'none'" ] ||
  fail "the api's answers do not get the strict Content-Security-Policy"
[ "$(header "$work/api" Cross-Origin-Opener-Policy)" = same-origin ] || fail "no COOP"
[ "$(header "$work/api" Cross-Origin-Resource-Policy)" = same-origin ] || fail "no CORP"
[ -n "$(header "$work/api" Permissions-Policy)" ] || fail "no Permissions-Policy"
[ -z "$(header "$work/api" Strict-Transport-Security)" ] || fail "HSTS over plain HTTP"
curl --silent --dump-header "$work/web" --output /dev/null --max-time 5 "$base/"
[ "$(header "$work/web" Content-Security-Policy)" = "default-src 'self'" ] ||
  fail "the proxy replaced the console's own Content-Security-Policy"

# Bodies: the api's limit (lowered to 1 KiB here), the MCP server's 1.5 MiB (the base64 of a sample
# of 1 MiB passes), the console's 64 KiB.
head -c 2048 /dev/zero >"$work/2k"
head -c 512 /dev/zero >"$work/512"
head -c 1400000 /dev/zero >"$work/1m"
head -c 1600000 /dev/zero >"$work/1600k"
head -c 70000 /dev/zero >"$work/70k"
[ "$(status --data-binary "@$work/512" "$base/api/messages")" = 200 ] ||
  fail "a body under the limit of the api was refused"
[ "$(status --data-binary "@$work/2k" "$base/api/messages")" = 413 ] ||
  fail "a body over the limit of the api was not refused with 413"
[ "$(status --data-binary "@$work/1m" "$base/mcp/")" != 413 ] ||
  fail "the base64 of a sample of 1 MiB did not reach the MCP server"
[ "$(status --data-binary "@$work/1600k" "$base/mcp/")" = 413 ] ||
  fail "a body over 1.5 MiB reached the MCP server"
[ "$(status --data-binary "@$work/70k" "$base/")" = 413 ] ||
  fail "a body over 64 KiB reached the console"
curl --silent --dump-header "$work/413" --output "$work/413.json" --max-time 5 \
  --data-binary "@$work/2k" "$base/api/messages"
case "$(header "$work/413" Content-Type)" in
  application/problem+json*) ;;
  *) fail "a 413 of the proxy is not a problem document" ;;
esac
jq -e '.status == 413' "$work/413.json" >/dev/null || fail "the 413 problem has no status"

# Requests per client address: the address the front gives, read from the right of
# X-Forwarded-For. The requests above came from the address of the front itself, with a budget
# of their own.
# The api gets the address the proxy found, not the chain: it counts by it too.
forwarded=$(curl --silent --max-time 5 --header "X-Forwarded-For: 198.51.100.9, 203.0.113.9" \
  "$base/api/healthz")
[ "$forwarded" = 203.0.113.9 ] ||
  fail "the api received X-Forwarded-For \"$forwarded\", not the client address 203.0.113.9"
# Nor the name and the scheme that a client writes in its request.
curl --silent --output /dev/null --dump-header "$work/seen" --max-time 5 \
  --header "X-Forwarded-Host: other.example" --header "X-Forwarded-Proto: https" "$base/api/healthz"
grep -qi '^seen: \[|\]' "$work/seen" ||
  fail "the api is told a name or a scheme by the client: $(grep -i '^seen:' "$work/seen")"

client=203.0.113.7
for n in $(seq 1 20); do
  code=$(status --header "X-Forwarded-For: $client" "$base/api/healthz") || code="no answer"
  [ "$code" = 200 ] || fail "request $n of $client got $code, under the limit of 20"
done
curl --silent --dump-header "$work/429" --output "$work/429.json" --max-time 5 \
  --header "X-Forwarded-For: $client" "$base/api/healthz"
[ "$(head -n 1 "$work/429" | cut -d ' ' -f 2)" = 429 ] || fail "request 21 of $client was not limited"
[ -n "$(header "$work/429" Retry-After)" ] || fail "a 429 of the proxy has no Retry-After"
case "$(header "$work/429" Content-Type)" in
  application/problem+json*) ;;
  *) fail "a 429 of the proxy is not a problem document" ;;
esac
jq -e '.status == 429 and .title == "Too Many Requests"' "$work/429.json" >/dev/null ||
  fail "the 429 problem is not as expected: $(cat "$work/429.json")"
# The proxy's own errors have the headers of any other answer.
for error in 429 413; do
  [ -z "$(header "$work/$error" Server)" ] || fail "a $error of the proxy sends a Server header"
  [ "$(header "$work/$error" X-Content-Type-Options)" = nosniff ] &&
    [ "$(header "$work/$error" X-Frame-Options)" = DENY ] ||
    fail "a $error of the proxy lacks the security headers"
done
# A client cannot leave its budget by writing an address of its own at the left.
[ "$(status --header "X-Forwarded-For: 198.51.100.1, $client" "$base/mcp/")" = 429 ] ||
  fail "a forged X-Forwarded-For escaped the limit: the address is not read from the right"
[ "$(status --header "X-Forwarded-For: 198.51.100.2" "$base/api/healthz")" = 200 ] ||
  fail "another client address was limited"
# A partner's AS2 messages (compose.as2.yaml) count with the calls of programs, not with the console.
[ "$(status --header "X-Forwarded-For: $client" "$base/as2")" = 429 ] ||
  fail "the messages of AS2 count with the console's files"
# The console's page and its files count apart (#881): the people of an office share an address.
for n in $(seq 1 20); do
  code=$(status --header "X-Forwarded-For: $client" "$base/assets/$n.js") || code="no answer"
  [ "$code" = 200 ] || fail "file $n of the console got $code, under its limit of 20"
done
[ "$(status --header "X-Forwarded-For: $client" "$base/assets/21.js")" = 429 ] ||
  fail "the files of the console have no limit"
# Who reloads it then gets a page that tries again by itself, and a program its problem document.
curl --silent --dump-header "$work/page" --output "$work/page.html" --max-time 5 \
  --header "X-Forwarded-For: $client" --header 'Accept: text/html,*/*;q=0.8' "$base/alerts"
if [ "$(head -n 1 "$work/page" | cut -d ' ' -f 2)" != 429 ] ||
  [ "$(header "$work/page" Content-Type)" != "text/html; charset=utf-8" ] ||
  [ "$(header "$work/page" Cache-Control)" != no-store ] ||
  [ "$(header "$work/page" X-Content-Type-Options)" != nosniff ] ||
  ! grep -q '<meta http-equiv="refresh" content="5">' "$work/page.html"; then
  fail "a browser over the limit gets no page that tries again"
fi
curl --silent --output "$work/page.json" --max-time 5 --header "X-Forwarded-For: $client" \
  --header 'Accept: text/html' "$base/api/healthz"
jq -e '.status == 429' "$work/page.json" >/dev/null ||
  fail "the api's refusals are not a problem document for a browser"

# Slow clients, over a raw connection (bash's /dev/tcp: nc keeps waiting while its input is
# open). closes_within <seconds> <what to send>: the proxy closes the connection in time.
closes_within() {
  start=$(date +%s)
  bash -c 'exec 3<>"/dev/tcp/127.0.0.1/$1"; printf "$2" >&3; timeout 20 cat <&3 >/dev/null' \
    bash "$port" "$2" || true
  [ $(($(date +%s) - start)) -le "$1" ]
}
closes_within 5 'GET /healthz HTTP/1.1\r\nHost: localhost\r\n' ||
  fail "a client sending its headers slowly kept its connection (header timeout of 2 s)"
closes_within 6 'POST /api/messages HTTP/1.1\r\nHost: localhost\r\nContent-Length: 100\r\n\r\n0123456789' ||
  fail "a client sending its body slowly kept its connection (body timeout of 3 s)"
closes_within 5 'GET /healthz HTTP/1.1\r\nHost: localhost\r\n\r\n' ||
  fail "an idle keep-alive connection stayed open (idle timeout of 2 s)"

# The access log: each request with the address of the client, its path and its status, and neither
# its headers (a token) nor its query; not the health checks.
curl --silent --output /dev/null --max-time 5 --header 'X-Forwarded-For: 203.0.113.20' \
  --header 'Authorization: Bearer check-proxy-token' --header 'Cookie: check-proxy-cookie=1' \
  "$base/api/logged?q=check-proxy-query"
docker logs "$name-proxy" >"$work/log" 2>&1
jq -R -e -s 'split("\n") | map(fromjson? // empty) | map(select(.logger == "http.log.access"
    and .request.client_ip == "203.0.113.20" and .request.uri == "/api/logged" and .status == 200))
  | length == 1' "$work/log" >/dev/null || fail "the access log does not have the request of a client"
! grep -q -e check-proxy-token -e check-proxy-cookie -e check-proxy-query "$work/log" ||
  fail "the proxy logs a header or the query of a request"
! grep -q '"uri":"/healthz"' "$work/log" || fail "the access log has the health checks"
# Those refused for their number are apart, with the address that was counted, and bounded: a client
# that sends many does not push the others out of the log.
seq 1 200 | sed 's|.*|url = '"$base"'/refused|; a output = /dev/null' >"$work/many"
curl --silent --max-time 60 --header 'X-Forwarded-For: 203.0.113.21' --config "$work/many" || true
docker logs "$name-proxy" >"$work/log" 2>&1
jq -R -e -s 'split("\n") | map(fromjson? // empty)
  | (map(select(.msg == "rate limit exceeded" and .key == "203.0.113.21")) | length | . >= 1 and . <= 40)
    and (map(select(.logger == "http.log.access" and .status == 429)) | length == 0)
    and (map(select(.logger == "http.log.access" and .request.uri == "/refused")) | length == 20)' \
  "$work/log" >/dev/null || fail "the refusals of the limit are not apart in the log, or not bounded"

# Connections open at once. holding <port> <how many> <command...>: runs the command while that many
# are open, none of which sends anything.
holding() {
  held_port=$1
  held=$2
  shift 2
  rm -f "$work/held"
  bash -c 'for _ in $(seq 1 "$2"); do exec {held}<>"/dev/tcp/127.0.0.1/$1"; done; : >"$3"; exec sleep 60' \
    bash "$held_port" "$held" "$work/held" &
  holder=$!
  while [ ! -f "$work/held" ]; do sleep 0.1; done
  sleep 0.3
  result=0
  "$@" || result=$?
  kill "$holder"
  wait "$holder" 2>/dev/null || true
  return "$result"
}
plain_client() {
  curl --silent --fail --output /dev/null --max-time 5 --header 'X-Forwarded-For: 198.51.100.6' "$base/healthz"
}
# The proxy closes a new connection, and passes its own health check all the same.
full() {
  ! plain_client && docker exec "$name-proxy" wget --quiet --spider http://127.0.0.1:8081/healthz
}
# closes_at <port> <how many> <check>: whether the check passes while that many are open. Tried more
# than once: the proxy gives up those that send nothing (2 s here), on a slow machine before the check.
closes_at() {
  for _ in 1 2 3 4 5; do
    holding "$@" && return
  done
  return 1
}
holding "$port" 20 plain_client || fail "a connection under the limit of 30 in all was closed"
closes_at "$port" 30 full || fail "the connections open at once have no limit, or stop the health check"
docker logs "$name-proxy" 2>&1 | grep -q '"msg":"too many connections","limit":"total"' ||
  fail "the proxy does not say that it closes connections"
taken=no
for _ in $(seq 1 20); do
  plain_client && taken=yes && break
  sleep 0.2
done
[ "$taken" = yes ] || fail "the proxy does not take connections again once others close"

# A replica that is gone is passed over, while the proxy still has its address (5 s) and after. The
# names are read again by the first request here, so that the address is there when it goes.
sleep 6
for n in $(seq 0 14); do
  code=$(status --header "X-Forwarded-For: 198.51.100.3" --data-binary "@$work/512" "$base/api/messages") ||
    code="no answer"
  [ "$code" = 200 ] || fail "request $n after a replica was stopped got $code: the other one runs"
  [ "$n" -ne 0 ] || docker rm --force "$name-replica" >/dev/null
  sleep 0.3
done

# A request that its client does not finish says nothing about the service behind: the others are
# answered as before, by the only replica left.
for _ in 1 2 3 4 5; do
  closes_within 10 'POST /api/messages HTTP/1.1\r\nHost: localhost\r\nX-Forwarded-For: 198.51.100.4\r\nContent-Length: 100\r\n\r\n0123456789' &
done
wait
code=$(status --header "X-Forwarded-For: 198.51.100.5" "$base/api/healthz") || code="no answer"
[ "$code" = 200 ] || fail "after requests that their clients did not finish, the next one got $code"

# The tls profile, offline: Caddy's own authority (local_certs) instead of Let's Encrypt.
printf 'local_certs\nskip_install_trust\n' >"$work/tls-extra.caddy"
: >"$work/ca.pem"
chmod 0644 "$work/tls-extra.caddy" "$work/ca.pem"
# tls_headers <domain>: the headers of the tls profile's answer for that domain, in $work/tls.
tls_headers() {
  domain=$1
  docker rm --force "$name-tls" >/dev/null 2>&1 || true
  docker run --detach --name "$name-tls" --network "$name" --network-alias "$domain" \
    --read-only --tmpfs /data --tmpfs /config --cap-drop ALL --cap-add NET_BIND_SERVICE \
    --security-opt no-new-privileges:true --publish 127.0.0.1::443 --publish 127.0.0.1::80 \
    --env "LIBREDI_DOMAIN=$domain" --env "LIBREDI_HOSTS=$domain" \
    --env LIBREDI_PROXY_CONNECTIONS_PER_ADDRESS=10 \
    --volume "$PWD/infra/caddy/Caddyfile.tls:/etc/caddy/Caddyfile.tls:ro" \
    --volume "$PWD/infra/caddy/server.caddy:/etc/caddy/server.caddy:ro" \
    --volume "$PWD/infra/caddy/routes.caddy:/etc/caddy/routes.caddy:ro" \
    --volume "$work/tls-extra.caddy:/etc/caddy/tls-extra.caddy:ro" --volume "$work/ca.pem:/ca.pem:ro" \
    "$image" caddy run --config /etc/caddy/Caddyfile.tls --adapter caddyfile >/dev/null
  tls_port=$(docker port "$name-tls" 443/tcp | head -n 1 | sed 's/.*://')
  http_port=$(docker port "$name-tls" 80/tcp | head -n 1 | sed 's/.*://')
  rm -f "$work/tls"
  for _ in $(seq 1 50); do
    curl --silent --insecure --dump-header "$work/tls" --output /dev/null --max-time 2 \
      --resolve "$domain:$tls_port:127.0.0.1" "https://$domain:$tls_port/api/healthz" && {
      docker logs "$name-tls" >"$work/start" 2>&1
      ! grep '"level":"error"' "$work/start" >&2 ||
        fail "the tls profile logs an error when it starts (above)"
      return
    }
    sleep 0.2
  done
  fail "the tls profile did not answer for $domain"
}
tls_headers edi.example.org
[ "$(header "$work/tls" Strict-Transport-Security)" = "max-age=31536000" ] ||
  fail "no HSTS for a real domain"

# TLS 1.2 and 1.3 only, and of TLS 1.2 only the suites with forward secrecy and an AEAD. OpenSSL is
# told to offer the others (SECLEVEL=0), or it would refuse them itself.
# tls_handshake <s_client options...>: whether the proxy agrees.
tls_handshake() {
  openssl s_client -connect "127.0.0.1:$tls_port" -servername edi.example.org "$@" \
    </dev/null >"$work/handshake" 2>&1 && ! grep -q 'Cipher is (NONE)' "$work/handshake"
}
tls_handshake -tls1_3 || fail "the proxy refuses TLS 1.3"
tls_handshake -tls1_2 || fail "the proxy refuses TLS 1.2"
# tls_refused <s_client options...>: the proxy itself says no, with an alert: a handshake that fails
# for another reason (an OpenSSL without these versions, a proxy that is down) proves nothing.
tls_refused() {
  ! tls_handshake "$@" || fail "the proxy takes $*: $(grep 'Cipher is' "$work/handshake")"
  grep -Eq 'alert (protocol version|handshake failure)' "$work/handshake" ||
    fail "the handshake with $* failed without an alert of the proxy: $(head -n 5 "$work/handshake")"
}
tls_refused -tls1 -cipher 'ALL:@SECLEVEL=0'
tls_refused -tls1_1 -cipher 'ALL:@SECLEVEL=0'
tls_refused -tls1_2 -cipher 'ALL:!ECDHE+AESGCM:!ECDHE+CHACHA20:@SECLEVEL=0'

# Plain HTTP is sent to HTTPS, for the domain; a request for another host gets no answer, over
# either, and none of these answers names the server.
curl --silent --head --max-time 5 --output "$work/redirect" --header 'Host: edi.example.org' \
  "http://127.0.0.1:$http_port/messages?environment=test"
[ "$(head -n 1 "$work/redirect" | cut -d ' ' -f 2)" = 308 ] &&
  [ "$(header "$work/redirect" Location)" = "https://edi.example.org/messages?environment=test" ] ||
  fail "the tls profile does not send HTTP to HTTPS"
[ -z "$(header "$work/redirect" Server)" ] || fail "the redirect to HTTPS sends a Server header"
[ "$(status --header 'Host: other.example' "http://127.0.0.1:$http_port/")" = 421 ] ||
  fail "the tls profile answers another host over HTTP"
[ "$(status --insecure --resolve "edi.example.org:$tls_port:127.0.0.1" \
  --header 'Host: other.example' "https://edi.example.org:$tls_port/")" = 421 ] ||
  fail "the tls profile answers another host over HTTPS"
# Those leave their lines in the access log too, cut short when the client makes them long.
long=$(head -c 3000 /dev/zero | tr '\0' a)
[ "$(status --header 'Host: other.example' "http://127.0.0.1:$http_port/$long?q=check-proxy-query")" = 421 ] ||
  fail "the tls profile answers another host with a long path"
docker logs "$name-tls" >"$work/log-tls" 2>&1
jq -R -e -s 'split("\n") | map(fromjson? // empty) | map(select(.logger == "http.log.access"))
  | (map(select(.status == 308 and .request.uri == "/messages")) | length == 1)
    and (map(select(.status == 421 and .request.host == "other.example")) | length == 3)
    and (map(.request.uri | length) | max == 512)' "$work/log-tls" >/dev/null ||
  fail "the access log of the tls profile lacks a redirect or a refusal, or has a long path whole"
! grep -q -e check-proxy-query -e environment=test "$work/log-tls" || fail "the tls profile logs a query"

tls_headers localhost
[ "$(head -n 1 "$work/tls" | cut -d ' ' -f 2)" = 200 ] || fail "the tls profile failed for localhost"
[ -z "$(header "$work/tls" Strict-Transport-Security)" ] || fail "HSTS was sent for localhost"
curl --silent --head --max-time 5 --output "$work/redirect" "http://localhost:$http_port/messages?a=b"
[ "$(header "$work/redirect" Location)" = "https://localhost/messages?a=b" ] ||
  fail "the tls profile does not send HTTP to HTTPS"
# Here the address of a connection is the client's: it has a limit of its own, for both ports.
tls_client() {
  curl --silent --insecure --output /dev/null --max-time 5 "https://localhost:$tls_port/api/healthz"
}
refused() { ! tls_client; }
tls_client || fail "the tls profile does not answer"
for each in "$tls_port" "$http_port"; do
  closes_at "$each" 10 refused || fail "the connections of one address have no limit on both ports"
done

# The certificate of a real domain, from an authority that asks for it over port 80, where the proxy
# also redirects and refuses: Pebble, on the same network, which resolves the domain to the proxy.
cat >"$work/pebble.json" <<'EOF'
{"pebble": {"listenAddress": "0.0.0.0:14000", "managementListenAddress": "0.0.0.0:15000",
  "certificate": "test/certs/localhost/cert.pem", "privateKey": "test/certs/localhost/key.pem",
  "httpPort": 80, "tlsPort": 443, "retryAfter": {"authz": 1, "order": 1},
  "profiles": {"default": {"description": "default", "validityPeriod": 7776000}}}}
EOF
chmod 0644 "$work/pebble.json"
docker run --detach --name "$name-pebble" --network "$name" --network-alias pebble \
  --env PEBBLE_VA_NOSLEEP=1 --volume "$work/pebble.json:/pebble.json:ro" \
  "$pebble_image" -config /pebble.json >/dev/null
docker cp "$name-pebble:/test/certs/pebble.minica.pem" "$work/ca.pem" >/dev/null
chmod 0644 "$work/ca.pem"
cat >"$work/tls-extra.caddy" <<'EOF'
cert_issuer acme {
  dir https://pebble:14000/dir
  trusted_roots /ca.pem
  disable_tlsalpn_challenge
}
EOF
tls_headers edi.example.org
openssl s_client -connect "127.0.0.1:$tls_port" -servername edi.example.org </dev/null 2>/dev/null |
  openssl x509 -noout -issuer | grep -q 'Pebble' ||
  fail "the tls profile did not get its certificate from the authority over port 80"

echo "OK: the proxy limits requests per address, bodies and slow clients, logs no header, sends its headers, and gets its certificate"
