#!/bin/sh
# Installs the Helm chart of infra/helm/libredi on a real cluster, in containers (kind), and checks
# what no rendering can: that the pods are admitted under the "restricted" Pod Security Standard and
# become ready, that the migrations run as a role that is no superuser, over TLS, that a message goes
# from the proxy to the archive and to the worker, that the network rules are applied, that an
# upgrade loses no request, and that KEDA reads the queues and adds workers.
#
#   scripts/test-helm-install.sh                          the images of `edge` (the last of main)
#   scripts/test-helm-install.sh 1.0.0                    those of a version
#   KEEP=1 scripts/test-helm-install.sh                   leaves the cluster, to look at it
#
# It takes about ten minutes, Docker, 4 CPUs, 6 GB of memory and openssl, jq and curl; the tools are
# those of infra/helm/tools.sh. Not in CI: run it before the version of the chart changes.
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
# shellcheck source=infra/helm/tools.sh
. "$root/infra/helm/tools.sh"
version=${1:-edge}
cluster=${CLUSTER:-libredi-helm}
# A release that KEDA 2.21 is tested with.
node=kindest/node:v1.36.4@sha256:099e049362a1526b2db71494e1947aae99bd16290d7c895f2b7ea312e3cbfaed
keda=https://github.com/kedacore/keda/releases/download/v2.21.2/keda-2.21.2.yaml
keda_sha256=92f869dfbc7f028cdde5f976dc6d3851d746783c47c2f8f68d8ff689f97c89e0

helm=$(helm_bin)
kind=$(kind_bin)
kubectl=$(kubectl_bin)
work=$(mktemp -d)
export KUBECONFIG="$work/kubeconfig"
forward=""
k() { "$kubectl" "$@"; }
edi() { "$kubectl" --namespace edi "$@"; }
say() { echo "== $*"; }
fail() { echo "FAIL: $*" >&2; exit 1; }

cleanup() {
  status=$?
  [ -z "$forward" ] || kill "$forward" 2>/dev/null || true
  if [ "$status" -ne 0 ] && [ -s "$KUBECONFIG" ]; then
    k get pods --all-namespaces --output wide >&2 || true
    edi get events --sort-by=.lastTimestamp 2>/dev/null | tail -n 30 >&2 || true
    for pod in $(edi get pods --output name 2>/dev/null); do
      echo "--- $pod" >&2
      edi logs "$pod" --tail 15 --all-containers >&2 || true
    done
  fi
  if [ -n "${KEEP:-}" ]; then
    echo "The cluster $cluster is left running; its kubeconfig is $KUBECONFIG"
  else
    "$kind" delete cluster --name "$cluster" >/dev/null 2>&1 || true
    rm -rf "$work"
  fi
  exit "$status"
}
trap cleanup EXIT

random() { head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
"$root/infra/helm/image-digests.sh" "$version" >"$work/images.yaml"

say "a cluster of one machine, whose network plugin applies NetworkPolicies"
"$kind" create cluster --name "$cluster" --image "$node" --wait 180s --quiet
[ -z "${NODE_CPUS:-}" ] || docker update --cpus "$NODE_CPUS" "$cluster-control-plane" >/dev/null

say "PostgreSQL with TLS, and an owner of the database that is no superuser"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=test authority" \
  -keyout "$work/ca.key" -out "$work/ca.crt" 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj "/CN=postgres" \
  -keyout "$work/tls.key" -out "$work/tls.csr" 2>/dev/null
echo "subjectAltName=DNS:postgres.postgres.svc.cluster.local" >"$work/san"
openssl x509 -req -in "$work/tls.csr" -CA "$work/ca.crt" -CAkey "$work/ca.key" -CAcreateserial \
  -days 2 -extfile "$work/san" -out "$work/tls.crt" 2>/dev/null
owner=$(random)
k create namespace postgres >/dev/null
k --namespace postgres create secret tls postgres --cert "$work/tls.crt" --key "$work/tls.key" >/dev/null
k --namespace postgres create secret generic password --from-literal=superuser="$(random)" >/dev/null
k --namespace postgres apply --filename - >/dev/null <<YAML
apiVersion: v1
kind: Service
metadata: { name: postgres }
spec: { selector: { app: postgres }, ports: [{ port: 5432 }] }
---
apiVersion: v1
kind: Pod
metadata: { name: postgres, labels: { app: postgres } }
spec:
  securityContext: { runAsUser: 70, runAsGroup: 70, fsGroup: 70 }
  containers:
    - name: postgres
      image: ghcr.io/imapanda/libredi-postgres:$version
      args: [postgres, -c, max_connections=200, -c, ssl=on, -c, ssl_cert_file=/tls/tls.crt, -c, ssl_key_file=/tls/tls.key]
      env:
        - { name: POSTGRES_USER, value: postgres }
        - { name: POSTGRES_DB, value: template_only }
        - name: POSTGRES_PASSWORD
          valueFrom: { secretKeyRef: { name: password, key: superuser } }
      readinessProbe: { exec: { command: [pg_isready, --host=127.0.0.1] }, periodSeconds: 2 }
      volumeMounts: [{ name: tls, mountPath: /tls }]
  volumes:
    - name: tls
      secret: { secretName: postgres, defaultMode: 0440 }
YAML
k --namespace postgres wait pod/postgres --for=condition=Ready --timeout=300s >/dev/null
sql() { k --namespace postgres exec --stdin postgres -- psql --quiet --no-align --tuples-only --set=ON_ERROR_STOP=1 "$@"; }
# What docs/kubernetes.md asks of a server that is not the image of infra/postgres: a role that may
# create roles, a database of its own, and pgmq installed by that role from its SQL file.
sql --username postgres --set=password="$owner" >/dev/null <<'SQL'
CREATE ROLE libredi LOGIN CREATEROLE PASSWORD :'password';
CREATE DATABASE libredi OWNER libredi;
SQL
sql --username libredi --dbname libredi --file /docker-entrypoint-initdb.d/10-pgmq.sql >/dev/null

say "the namespace, held to the restricted standard, its Secret and its archive"
k create namespace edi >/dev/null
k label namespace edi pod-security.kubernetes.io/enforce=restricted >/dev/null
k --namespace edi create configmap postgres-ca --from-file=ca.crt="$work/ca.crt" >/dev/null
admin="libredi_$(random | cut -c1-16)_$(head -c 32 /dev/urandom | openssl base64 -A | tr '+/' '-_' | tr -d '=')"
scaler=$(random)
edi create secret generic libredi \
  --from-literal=POSTGRES_PASSWORD="$owner" \
  --from-literal=LIBREDI_API_DB_PASSWORD="$(random)" \
  --from-literal=LIBREDI_WORKER_DB_PASSWORD="$(random)" \
  --from-literal=LIBREDI_CONNECTORS_DB_PASSWORD="$(random)" \
  --from-literal=LIBREDI_AUTOSCALER_DB_PASSWORD="$scaler" \
  --from-literal=LIBREDI_ADMIN_TOKEN="$admin" >/dev/null
# One machine: a folder of it stands for the shared volume. A folder of NFS is prepared the same way.
docker exec "$cluster-control-plane" install --directory --owner=10001 --group=10001 --mode=0750 /archive
k apply --filename - >/dev/null <<'YAML'
apiVersion: v1
kind: PersistentVolume
metadata: { name: archive }
spec:
  capacity: { storage: 1Gi }
  accessModes: [ReadWriteMany]
  storageClassName: shared
  hostPath: { path: /archive }
YAML

cat >"$work/values.yaml" <<'YAML'
existingSecret: libredi
database:
  host: postgres.postgres.svc.cluster.local
  ca: { configMap: postgres-ca }
archive: { storageClassName: shared, size: 1Gi }
proxy: { hosts: [edi.example.org] }
networkPolicy:
  database:
    - { namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: postgres } } }
YAML
apply() {
  "$helm" upgrade --install libredi "$root/infra/helm/libredi" --namespace edi --wait --timeout 10m \
    --values "$work/images.yaml" --values "$work/values.yaml" "$@" >"$work/helm.log" 2>&1 ||
    { grep -v 'symbolic link' "$work/helm.log" >&2; fail "helm did not finish"; }
}

say "helm install"
apply
edi get job libredi-migrate --output jsonpath='{.status.succeeded}' | grep -qx 1 || fail "the migrations did not run"
edi get networkpolicy libredi-migrate >/dev/null 2>&1 && fail "the policy of the migrations stays"
tls=$(sql --username postgres --dbname libredi --command \
  "SELECT count(*) FILTER (WHERE NOT ssl) || ' of ' || count(*) FROM pg_stat_ssl JOIN pg_stat_activity USING (pid) WHERE usename LIKE 'libredi%login'")
case "$tls" in "0 of 0" | [1-9]*) fail "connections to PostgreSQL without TLS: $tls" ;; esac
echo "$tls connections of the services without TLS"

say "a request through the proxy"
edi port-forward service/libredi-proxy 18090:80 >"$work/forward.log" 2>&1 &
forward=$!
base=http://127.0.0.1:18090
web() { curl --fail --silent --show-error --max-time 20 --header 'Host: edi.example.org' "$@"; }
tries=0
until web "$base/healthz" >/dev/null 2>&1; do
  tries=$((tries + 1))
  [ "$tries" -lt 30 ] || fail "the proxy does not answer"
  sleep 1
done
web "$base/" | grep -qi '<html' || fail "no console"
web "$base/api/readyz" | jq --exit-status '.status == "ok"' >/dev/null || fail "the api is not ready"
web "$base/mcp/healthz" >/dev/null || fail "no MCP server"
[ "$(curl --silent --output /dev/null --write-out '%{http_code}' --header 'Host: other.example.org' "$base/api/healthz")" = 421 ] ||
  fail "the proxy answers to a host that is not in proxy.hosts"
post() {
  printf "UNB+UNOC:3+1:14+2:14+300101:1200+%s'" "$1" |
    web --request POST "$base/api/messages?environment=test&direction=inbound&fileName=$1.edi" \
      --header "Authorization: Bearer $admin" --header 'Content-Type: application/octet-stream' --data-binary @-
}
message=$(post first | jq --raw-output .id)
# It is no whole interchange: what counts is that the worker read it from the archive and said so.
tries=0
until [ "$(web "$base/api/messages/$message" --header "Authorization: Bearer $admin" | jq --raw-output .state)" = failed ]; do
  tries=$((tries + 1))
  [ "$tries" -lt 60 ] || fail "the worker did not take the message $message"
  sleep 1
done
echo "message $message: archived by the api, read by the worker"

say "the network"
# reach <service> <host> <port>: whether its pod opens a connection, with the Node.js of its image.
reach() {
  edi exec "deploy/libredi-$1" -- node -e '
    const s = require("node:net").connect({ host: process.argv[1], port: Number(process.argv[2]), timeout: 4000 });
    s.on("connect", () => { console.log("open"); process.exit(0); });
    for (const e of ["error", "timeout"]) s.on(e, () => { console.log("closed"); process.exit(0); });
  ' "$2" "$3"
}
ip() { edi get service "libredi-$1" --output jsonpath='{.spec.clusterIP}'; }
expect() {
  found=$(reach "$2" "$3" "$4")
  [ "$found" = "$1" ] || fail "from $2 to $3:$4 is $found, and should be $1"
  echo "$2 to $3:$4 is $1"
}
database=$(k --namespace postgres get service postgres --output jsonpath='{.spec.clusterIP}')
expect open worker "$(ip translator)" 8080
expect open api "$(ip connectors)" 8080
expect open api "$database" 5432
expect closed worker "$(ip api)" 8080
expect closed translator "$(ip api)" 8080
expect closed translator "$database" 5432
expect closed mcp "$database" 5432
expect closed web "$(ip translator)" 8080
for service in api worker translator mcp web; do expect closed "$service" 1.1.1.1 443; done

say "an upgrade that restarts every api, under requests"
kill "$forward" 2>/dev/null || true
# From inside, through the proxy's Service, as an ingress controller comes.
k create namespace ingress >/dev/null
cat >>"$work/values.yaml" <<'YAML'
  proxy:
    - { namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: ingress } } }
YAML
apply
api_image=$(edi get deployment libredi-api --output jsonpath='{.spec.template.spec.containers[0].image}')
k --namespace ingress run caller --image "$api_image" --restart Never --command -- node -e '
  let ok = 0, bad = 0, stop = false;
  process.on("SIGTERM", () => { stop = true; });
  setTimeout(() => { stop = true; }, 110_000);
  const http = require("node:http");
  const ask = () => new Promise((done) => {
    const r = http.get("http://libredi-proxy.edi/api/readyz", { headers: { host: "edi.example.org" }, timeout: 15_000, agent: false },
      (a) => { a.resume(); a.on("end", () => done(a.statusCode)); });
    r.on("timeout", () => r.destroy(new Error("timeout")));
    r.on("error", (e) => done(e.message));
  });
  (async () => {
    while (!stop) {
      const answer = await ask();
      if (answer === 200) ok += 1; else { bad += 1; console.log("answer", answer); }
      await new Promise((r) => setTimeout(r, 100));
    }
    console.log(JSON.stringify({ ok, bad }));
  })();' >/dev/null
k --namespace ingress wait pod/caller --for=condition=Ready --timeout=60s >/dev/null
sleep 5
apply --set api.env.LOG_LEVEL=warn --set proxy.env.LIBREDI_PROXY_RATE_EVENTS=1000
k --namespace ingress wait pod/caller --for=jsonpath='{.status.phase}'=Succeeded --timeout=180s >/dev/null
k --namespace ingress logs caller | tail -n 5
k --namespace ingress logs caller | tail -n 1 | jq --exit-status '.ok > 100 and .bad == 0' >/dev/null ||
  fail "requests failed during the upgrade"

say "KEDA adds workers when jobs wait"
curl --fail --silent --show-error --location --max-time 120 --output "$work/keda.yaml" "$keda"
echo "$keda_sha256  $work/keda.yaml" | sha256sum --check --quiet || fail "the checksum of KEDA's manifest"
k apply --server-side --filename "$work/keda.yaml" >/dev/null
k --namespace keda wait deployment --all --for=condition=Available --timeout=300s >/dev/null
sql --username libredi --dbname libredi --set=password="$scaler" <"$root/infra/helm/autoscaler-role.sql" >/dev/null
k --namespace postgres exec --stdin postgres -- env PGPASSWORD="$scaler" \
  psql --host 127.0.0.1 --username libredi_autoscaler --dbname libredi \
  --command 'SELECT message FROM pgmq.q_messages' >/dev/null 2>&1 && fail "the login of KEDA reads the jobs"
# `require`: the KEDA operator does not know the authority of this server.
apply --set worker.autoscaling.enabled=true --set worker.autoscaling.maxReplicas=4 \
  --set worker.autoscaling.jobsPerReplica=10 --set queueScaling.sslMode=require
edi wait scaledobject/libredi-worker --for=condition=Ready --timeout=120s >/dev/null
workers() { edi get deployment libredi-worker --output jsonpath='{.spec.replicas}'; }
# Forty jobs that wait for real: this session holds their rows, and the workers skip what is locked.
sql --username postgres --dbname libredi >/dev/null <<'SQL' &
BEGIN;
INSERT INTO pgmq.q_messages (vt, message) SELECT clock_timestamp() + interval '3 seconds', '{}' FROM generate_series(1, 40);
COMMIT;
BEGIN;
SELECT count(*) FROM (SELECT FROM pgmq.q_messages FOR UPDATE) AS held;
SELECT pg_sleep(150);
ROLLBACK;
SQL
holder=$!
tries=0
until [ "$(workers)" = 4 ]; do
  tries=$((tries + 1))
  [ "$tries" -lt 70 ] || { edi get hpa >&2; fail "still $(workers) workers with 40 jobs waiting"; }
  sleep 2
done
echo "40 jobs waiting, 10 for a worker: $(workers) workers"
kill "$holder" 2>/dev/null || true

say "helm uninstall leaves the archive"
"$helm" uninstall libredi --namespace edi --wait >/dev/null 2>&1
edi get persistentvolumeclaim libredi-archive >/dev/null || fail "the claim of the archive is gone"
echo "The chart installs, serves, upgrades and scales on $node."
