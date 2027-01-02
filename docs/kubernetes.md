# Kubernetes

The Helm chart of [`infra/helm/libredi`](../infra/helm/libredi) runs the services of
[`compose.yaml`](../compose.yaml) on a Kubernetes cluster: several machines, replicas that survive
the loss of one, and workers that are added when jobs wait (#176, [ADR 2](adr/0002-technical-services-and-horizontal-scaling.md)).

> **Where it stands.** The supported way to run Libredi 1.0 is one machine with Docker Compose
> ([install](install.md), [production readiness](production-readiness.md)). The chart comes before
> the milestone it belongs to (M10), for those who already run a cluster. Every change of it is
> rendered, checked against the schemas of Kubernetes and compared with `compose.yaml` in CI.
> [`scripts/test-helm-install.sh`](../scripts/test-helm-install.sh) installs it on a cluster in
> containers, by hand; what it has shown, and what it has not yet, is in
> [#830](https://github.com/imapanda/libredi/issues/830). Nobody has run it in
> production. The backup, restore, health and go-live scripts of this repository are for the Compose
> stack: on a cluster, backups are yours to make ([below](#backups)). The chart has neither the
> AS2 gateway ([AS2](as2-gateway.md)) nor the shadow mode ([pilot](pilot.md)).

## What it needs

| | |
| --- | --- |
| Kubernetes | 1.35 or later, the releases that Kubernetes maintains |
| Helm | 4 |
| Network | A plugin that applies NetworkPolicies (Calico, Cilium, or the one of your provider when it says so). Without one, the rules of [the network](#network) are accepted and do nothing |
| Storage | A volume that several machines write to (`ReadWriteMany`), with hard links and `fsync`, for the archive: NFS 4 or CephFS. SMB shares have no hard links. The S3 backend of `@libredi/archive` is not wired into the services yet |
| PostgreSQL | 18, yours: [next section](#postgresql) |
| In front | An Ingress controller, or a Gateway, that ends TLS |
| Optional | [KEDA](https://keda.sh) for the workers and the connectors, metrics-server for the api and the translator ([autoscaling](#autoscaling)) |

### PostgreSQL

The chart installs no database: a server with its backups, its replica and its upgrades is a product
of its own, from your provider or an operator such as CloudNativePG. Libredi asks of it:

- **PostgreSQL 18**, and `max_connections` of 200 or more (`database.maxConnections` tells the chart
  how many: [connections](#connections)).
- **A database of its own, and a role that owns it** and may create roles (`CREATEROLE`). It needs
  not be a superuser. The migrations create the schemas and the group roles as this role, and give
  each service its login.
- **[pgmq](https://github.com/pgmq/pgmq) 1.13.1, installed by that same role from its SQL file**, the
  one of [`infra/postgres/Dockerfile`](../infra/postgres/Dockerfile), before the first installation.
  It is plain SQL, so a managed server takes it without an extension:

  ```bash
  curl -fsSLO https://raw.githubusercontent.com/pgmq/pgmq/v1.13.1/pgmq-extension/sql/pgmq.sql
  echo "e861fcbd8c602df70a00eb9d230b1a2f591860a2230b9a6084172e3eff463642  pgmq.sql" | sha256sum -c
  psql "$OWNER_URL" --set=ON_ERROR_STOP=1 --file=pgmq.sql
  ```

  No other extension is needed.
- **One installation on a server**, or several with the same owner: the roles of Libredi belong to the
  server, and only the role that created them may use them. The migrations also take the right to
  connect to the database from everyone else: give it back to what watches it
  (`GRANT CONNECT ON DATABASE libredi TO <role>`).
- **Direct connections.** The workers listen for notifications and the connectors hold session locks:
  a pooler in transaction mode (PgBouncer, the pooler of a provider) breaks both.
- **TLS**, with a certificate that names the host you give. `database.ca.configMap` names a ConfigMap
  with the authority when it is not a public one.
- For the SFTP gateway, a second database and its role, both named `sftpgo`, as
  [`20-sftpgo.sh`](../infra/postgres/20-sftpgo.sh) creates them.

## Install

1. **A namespace**, held to the strictest [Pod Security Standard](https://kubernetes.io/docs/concepts/security/pod-security-standards/),
   which the chart meets:

   ```bash
   kubectl create namespace libredi
   kubectl label namespace libredi pod-security.kubernetes.io/enforce=restricted
   ```

2. **The Secret.** The chart never creates one, and never holds a secret in its values: it names one
   that exists. Its keys are the variables of [`.env.example`](../.env.example). Create it with what
   you use for secrets (External Secrets, Sealed Secrets, SOPS), or by hand, from a file that only
   you can read, for example `libredi.env`:

   | Key | For |
   | --- | --- |
   | `POSTGRES_PASSWORD` | The role that owns the database. Only the migration job has it |
   | `LIBREDI_API_DB_PASSWORD`, `LIBREDI_WORKER_DB_PASSWORD`, `LIBREDI_CONNECTORS_DB_PASSWORD` | The logins of the services, which the migration job creates |
   | `LIBREDI_ADMIN_TOKEN` | The first API token, for 24 hours |
   | `CONNECTORS_API_SECRET` | The connection tests of the endpoints; absent, they are off |
   | `LIBREDI_SEAL_PRIVATE_KEYS`, `LIBREDI_SEAL_PUBLIC_KEY` | The [stored secrets](connectors.md#stored-secrets) of the endpoints; absent, none can be stored |
   | `SFTPGO_DB_PASSWORD` | The SFTP gateway |
   | `LIBREDI_AUTOSCALER_DB_PASSWORD` | The login of KEDA, which the migration job creates ([autoscaling](#autoscaling)) |

   ```bash
   kubectl --namespace libredi create secret generic libredi --from-env-file=libredi.env
   ```

   The passwords go into URLs: 16 characters or more, letters, digits, `.`, `_`, `~` and `-`.
   `scripts/init-env.sh`, run in a copy of the repository, writes a `.env` with all of them but the
   last. After a change of the Secret, run `helm upgrade`, which sets the passwords of the logins
   again, then `kubectl rollout restart deployment`: a pod reads its variables once.

3. **The images**, by digest. A tag can move; a digest is what was signed
   ([verifying an image](ci-cd.md#verifying-an-image)). The chart refuses anything else. Take the
   chart and the images of one version: the chart of `main` goes with the images of `edge`, and not
   with those of 1.0.0-rc.1, which came before it.

   ```bash
   infra/helm/image-digests.sh 1.0.0 > images.yaml
   ```

4. **The values.** [`values.yaml`](../infra/helm/libredi/values.yaml) says what each one is for, and
   [`infra/helm/tests`](../infra/helm/tests) has examples. The least:

   ```yaml
   existingSecret: libredi
   database:
     host: postgres.example.org
   archive:
     storageClassName: nfs
   proxy:
     hosts: [edi.example.org]
     # The addresses of the pods of your ingress controller, and of a load balancer before them that
     # hides the client's: whose X-Forwarded-For is believed. The limits of requests are counted by
     # the address found there.
     trustedProxies: 10.42.0.0/16
   ingress:
     enabled: true
     className: example
     tlsSecret: edi-example-org-tls
   networkPolicy:
     database:
       - { ipBlock: { cidr: 192.0.2.10/32 } }
     proxy:
       - { namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: ingress } } }
   ```

5. **Install.** The migrations run first, as a job; `helm` waits until every service is ready.

   ```bash
   helm upgrade --install libredi infra/helm/libredi --namespace libredi \
     --values images.yaml --values values.yaml --wait --timeout 35m
   ```

Then [create an admin token of your own](install.md) with the first one, and a partner.

Two things to know of the Ingress: let bodies of 50 MiB through, the largest file of the api, and
waits of two minutes, the longest promotion. Both are settings of your controller
(`ingress.annotations`).

### The configuration of the services

Flows, mappings, partners, endpoints and alert settings are in the database, through the console and
the API, as with Compose. What Compose reads from its configuration folder:

| Folder of Compose | Here |
| --- | --- |
| `connectors/connectors.json` | `connectors.config`, the same content as YAML. The url of its `intake` is `http://<release>-api:8080` |
| `secrets/` | `connectors.secretFiles.existingSecret`: a Secret whose keys are the names of the files |
| `registries/` | `worker.registries.existingClaim`: a volume with the JSON files that you built ([registry generator](registry-generator.md)). They are too large for a ConfigMap |
| `retention/retention.json` | `worker.retention`, and `worker.retentionApply` |
| `alerts/alerts.json` | The console or the API ([alerts](operations.md#alerts)) |
| ERP drop folders | `connectors.dropFolders`: volumes that exist already |

A change of a value restarts the pods that read it, one at a time.

### The administrator of the SFTP gateway

The gateway has none until you create it. SFTPGo's web admin is off, as its setup page would make one
of whoever posts it first ([the administrator](sftp-gateway.md#the-administrator)):

1. Add a random `SFTPGO_ADMIN_PASSWORD` to the Secret, and run `helm upgrade` with
   `--set sftpGateway.createAdministrator=true`. The gateway creates `admin` when it starts.
2. Run `helm upgrade` again without it: the administrator stays, and no pod is given its password.
3. Reach the REST API, which is never published:

   ```bash
   kubectl --namespace libredi port-forward service/libredi-sftp-gateway 8090:8080
   ```

In a copy of the repository, `scripts/sftp-gateway.sh` then makes the rules, the account of the
sweeper and the users, as in the [install guide](install.md#first-partner-over-sftp). Give it the
password in `SFTPGO_ADMIN_PASSWORD`, `--hook http://libredi-connectors:8080/hooks/sftpgo/upload` for
`rules`, and `SFTPGO_EXEC="kubectl --namespace libredi exec deploy/libredi-sftp-gateway --"` for
`user`. The files it keeps in `config/secrets` go into the Secret of `connectors.secretFiles`.

### The owner of the archive

The four services that share the archive run as the user 10001 (`archiveUser`), and Kubernetes gives
the volume to that group when the storage driver supports it (`fsGroup`). NFS drivers often do not:
then give the exported folder to 10001 yourself, once, or no file can be stored.

## How the containers run

As in Compose ([how the containers run](operations.md#how-the-containers-run)): no root, a read-only
root file system, no capability, no privilege to gain, the same limits of memory and CPU, and each
secret given only to the services that need it. Added here: no service-account token, the default
seccomp profile asked for by name, and no variables made from the names of the Services. The tests
of the chart compare both, and fail when `compose.yaml` changes without the chart.

What Kubernetes cannot say in a chart, and Compose does:

| Compose | Here |
| --- | --- |
| A limit on the processes of each container | `podPidsLimit`, a setting of the kubelet, for every pod of a machine |
| `noexec` on the folders in memory | Folders in memory with a size, which can hold a program. The container still has no way to gain a right |
| Logs rotated by size | The settings of the kubelet (`containerLogMaxSize`), or your log collector. Logs are customer data ([ADR 14](adr/0014-what-errors-logs-and-alerts-quote.md)) |
| A container that fails its health check is reported | It is restarted, after a minute of failures |

## Network

Every pod of the release refuses everything both ways; then:

| From | To |
| --- | --- |
| Whoever `networkPolicy.proxy` names | The proxy |
| Proxy | api, MCP server, console |
| MCP server | api |
| api | connectors (connection tests), PostgreSQL |
| worker | translator, PostgreSQL |
| connectors | api (intake), PostgreSQL, **the Internet** and the networks of `networkPolicy.connectorsInternal` |
| SFTP gateway | connectors (the upload hook), PostgreSQL |
| connectors | SFTP gateway (the sweeper) |
| `networkPolicy.sftp`, everyone by default | SFTP gateway, port 2022 |
| `networkPolicy.metrics`, when `metrics` is on | The metrics of each service, port 9464 |

The translator and the console open no connection at all, not even to the DNS. The connectors reach
no private network unless told: a partner or an ERP on one goes into both
`networkPolicy.connectorsInternal` and the `egress.allow` of `connectors.config`, which is the
service's own guard ([outbound destinations](connectors.md#outbound-destinations)). In a cluster whose
pods or machines have public addresses, those count as the Internet.

A cluster whose network plugin ignores NetworkPolicies accepts them without a word. Check, from the
console, which may reach nothing:

```bash
kubectl --namespace libredi exec deploy/libredi-web -- node -e '
  require("node:net").connect({ host: "1.1.1.1", port: 443, timeout: 4000 })
    .on("connect", () => { console.log("NOT APPLIED"); process.exit(1); })
    .on("error", () => { console.log("applied"); process.exit(0); })
    .on("timeout", () => { console.log("applied"); process.exit(0); })'
```

If the DNS of the cluster does not run as `k8s-app: kube-dns` in `kube-system` (a cache on each
machine, for example), name it in `networkPolicy.dns`.

## Replicas and failures

Each service has two replicas, on two machines when there are two, and a budget that lets one go at
a time, so a machine can be drained. An update adds a new pod, waits until it can work (`/readyz`),
then stops an old one. The api, the MCP server and the console go on serving for 40 seconds then, as
the DNS of the cluster may still send the proxy to them. Each service then ends what it has in hand,
or hands it back, within 18 seconds ([stopping and starting](operations.md#stopping-and-starting)).
A job whose worker disappears is not lost: it comes back when its lease ends
([queues](operations.md#a-queue-that-does-not-drain)).

A service that starts before PostgreSQL answers waits for it, 5 minutes at most. When PostgreSQL goes
away later, the api and the connectors are taken out of their Service and not restarted. The worker
stops by itself and is started again, so its pods count restarts during an outage.

The SFTP gateway has one replica: several need storage and host keys they share
([several replicas](sftp-gateway.md#several-replicas)). It stops before the new one starts, and
partners connect again.

The limits of requests of the proxy and of the api, and the limit of connections of the proxy, are
counted by each replica: two replicas let through up to twice as much.

The proxy is checked from inside its container, as in Compose: it refuses connections from the machine
once it has as many as it takes. So a proxy that is full is not restarted, and not taken out of the
Service either; one that the network does not reach is not seen by Kubernetes.

### Connections

Each replica holds connections to PostgreSQL ([how many](operations.md#connections)). Workers that
are added because jobs wait, until the server refuses the next one, would turn a slow hour into an
outage. So the chart counts: every service at its most replicas, and two more each for an update
under way, the pod that starts and the one that stops. Over `database.maxConnections` less
`database.reservedConnections`, `helm` refuses the values and says both figures. It does the same for
one service over three quarters of them, which is all that the migration job lets a login open. Keep
both values true: a provider often reserves more than the 3 of PostgreSQL. The job sets these shares
when it runs: after a change of `max_connections`, run `helm upgrade` again.

A worker counts too, when it starts: with no room for its connections and the 30 it leaves to the
other services, it says `PostgreSQL has no room for this replica`, stops, and is started again until
there is ([the connections](scaling.md#the-connections-of-postgresql)).

## Autoscaling

Off by default.

- **The worker and the connectors, on the jobs that wait.** `worker.autoscaling.enabled` and
  `connectors.autoscaling.enabled` create a KEDA `ScaledObject`, which counts the jobs of
  `messages` and `worker_events`, or of `connectors_deliver`, that are due and that nobody has
  taken, and asks for a replica per `jobsPerReplica` of them.
- **The api and the translator, on the CPU.** `api.autoscaling.enabled` and
  `translator.autoscaling.enabled` create a HorizontalPodAutoscaler, for which metrics-server is
  enough: the translator computes and has no queue of its own. `targetCPU` is the CPU that a replica
  uses, on average, when one more is added.

Why KEDA and not the Prometheus adapter: it needs the least. KEDA counts in PostgreSQL itself, so it
is the one thing to install. The adapter needs Prometheus as well, scraping each replica, and reads
`libredi_queue_depth`, which the consumers themselves export: with no consumer left, the figure that
should call for one is gone.

To turn it on:

1. Install [KEDA](https://keda.sh/docs/latest/deploy/), 2.21 or later. A cluster has one.
2. Put a password in the key `LIBREDI_AUTOSCALER_DB_PASSWORD` of the Secret. The migration job gives
   it to the login `libredi_autoscaler`, which can read when the jobs of three queues are due and were
   last taken, and nothing of what they hold.
3. Let the KEDA operator reach PostgreSQL, from its own namespace. When it does not know the
   authority of the server's certificate, set `queueScaling.sslMode: require`: encrypted, the server
   not checked, for a login that reads only counts.
4. Set `enabled`, and a `maxReplicas` the connections allow. Then look at
   `kubectl get scaledobject`: until `READY` is `True`, nothing scales. The number of replicas is then
   the autoscaler's: a service has one replica until it says otherwise, in a new installation and for
   a moment in one that turns it on. Turn it on at a quiet hour.

KEDA counts every 30 seconds, by the indexes of each queue, and stops at what the most replicas would
ask for. What it reads follows the number of partners and endpoints with jobs in hand, and not the
number of jobs: 16 MB, in memory, for a million jobs of 500 of them. Workers that keep up
leave nothing waiting, which reads as no need of them, so they go slowly: one a minute, after five
minutes without need, and never below `minReplicas`, 1 at least, as the worker also runs the alerts
and the retention. When PostgreSQL does not answer KEDA, the number of replicas stays as it is.

Adding workers helps while they are what is slow. When PostgreSQL is, it does not
([performance](performance.md)).

## Upgrades

Read the upgrade notes of each version in between ([upgrades](upgrades.md)). As on one machine, the
services stop, the database is migrated, and they start again: two versions do not run side by side
([why](upgrades.md#why-the-services-stop)). `maintenance` does it, with no other tool:

```bash
# 1. In the copy of the repository of the version that runs: stop the api, the worker and the connectors.
helm upgrade libredi infra/helm/libredi --namespace libredi --reuse-values --set maintenance=true --wait
# 2. Back up (below).
# 3. In the one of the new version: migrate, then start everything again.
infra/helm/image-digests.sh 1.1.0 > images.yaml
helm upgrade libredi infra/helm/libredi --namespace libredi \
  --values images.yaml --values values.yaml --wait --timeout 35m
```

Meanwhile the console does not work, partners' files wait where they are, and the SFTP gateway keeps
what it receives for the sweeper of the connectors ([files left in in](sftp-gateway.md#files-left-in-in)).

Without the first step, the migration job refuses to change a database that it sees a service of the
version before connected to. It cannot see them all: an api with nothing to do holds no connection.

A change of your values, on the same version, needs none of this: the job finds nothing to apply, and
the pods are replaced one by one while the others serve.

If the job fails, `helm` stops there: the services stay as they were, running or stopped, and its logs
are kept (`kubectl --namespace libredi logs job/libredi-migrate`). The migrations are applied all or
none, and the logs say which: as long as they say that nothing was changed, the version before can
start again (`helm rollback libredi <revision>`, the one before `maintenance`). Two limits can stop
it:

- **`migrate.maxWaitSeconds`**, 60: the migrations would hold large tables for longer than that. The
  job says how long: set it to accept that time, and upgrade again. It can only say so once the
  services are stopped: look at [what the migrations hold](upgrades.md#what-the-start-does) before.
- **`migrate.activeDeadlineSeconds`**, 30 minutes: the job itself. Keep it above the first one, and
  `--timeout` above it.

`helm rollback` brings back the pods of a version before, and undoes no migration: once one is applied,
the way back is the backup ([upgrades](upgrades.md)).

## Backups

`scripts/backup.sh` and `scripts/restore.sh` work on the Compose stack. On a cluster, back up, in
this order so that no message refers to a file that the backup lacks:

1. PostgreSQL, with what your server offers (snapshots, point-in-time recovery);
2. then the archive, whose files are written once and never change: a copy of the volume at any
   later moment holds all that the database refers to, apart from what retention removed since;
3. the Secret, kept apart from both: without the sealing keys, the secrets of the endpoints cannot
   be opened.

After a restore of PostgreSQL to a time shortly before, leave `worker.retentionApply` off for a month:
the archive holds files that the restored database does not know, and retention might remove those
([retention](operations.md#retention)).

`helm uninstall` leaves the claims of the archive and of the SFTP gateway, and the Secret: installed
again under the same name in the same namespace, the chart takes them back. A claim
deleted by hand takes its volume with it, unless the storage class says `Retain`: make it say so.

## Check the chart

```bash
scripts/check-helm.sh          # lint, schemas and comparison with compose.yaml: in CI
scripts/test-helm-install.sh   # installs it on a real cluster in containers: by hand, fifteen minutes
```
