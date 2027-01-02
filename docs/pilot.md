# Shadow pilot

How to run the shadow pilot ([#159](https://github.com/imapanda/libredi/issues/159)) on a machine
of your own: Libredi receives a copy of what the partners send the EDI provider, translates it as
it would in production, and delivers into folders of that machine; every morning its files of the
day before are compared with the provider's. The provider stays the one the business relies on.
The pilot ends when the [exit criteria](pilot-exit-criteria.md) hold.

| Step | Section |
| --- | --- |
| Where the real data may and may not be | [Rules](#rules-for-real-data) |
| A private machine, its folders, Libredi and the command line | [The machine](#the-machine) |
| The registries, the partners, the endpoints and the flows | [Configuration](#configuration) |
| The copies of the provider's files, every day, and their day | [Feeding the pilot](#feeding-the-pilot) |
| The comparison of each morning, and what to do with a difference | [Every day](#every-day) |
| Pausing, and ending the pilot | [Stopping](#stopping) |
| The whole kit, first, with fictitious data | [Try it first](#try-it-first) |

## Rules for real data

- **Only on the pilot machine**: a machine you control, with an encrypted disk. Never in a Git
  checkout, never on GitHub (no issue, no pull request, no attachment), never on a shared or
  development server. No AI assistant, coding agent or MCP client is given the folders of the
  pilot, nor run from them. Reports, logs (`docker compose logs`), screenshots of the console
  and fixtures made from real files are real data too: they stay on the machine.
- **Libredi sends nothing to anyone**: during the pilot, every endpoint is a folder of the pilot
  machine (kind `folder` in `connectors.json`, `local-folder` in the api). No endpoint names a
  real partner's server, a real mailbox, a webhook or the real ERP: the provider keeps doing
  that. No alert is sent either: no `config/alerts/alerts.json` during the pilot. And nothing
  is published beyond the machine: no `--domain`, `--sftp`, `LIBREDI_TLS_BIND` or
  `LIBREDI_SFTP_BIND`.
- **What leaves the machine is counts and decisions**: the summary of the end of the pilot in
  [#162](https://github.com/imapanda/libredi/issues/162), without a partner name, a number or a
  value taken from a file.
- **Backups** are encrypted to keys kept apart ([backup](backup.md)), on an encrypted disk or an
  offline medium you control, never on a shared server or a cloud service shared with
  development; the folders of the pilot are deleted when it ends ([Stopping](#stopping)).

## The machine

A Linux machine (amd64 or arm64) with Docker Engine 28 or later, 2 vCPUs and 4 GiB of memory
([requirements](install.md#requirements)), and, for the command line, Git, Node.js 26.15.1,
pnpm 12.15.0 ([command line](install.md#command-line)), `curl` and `jq`. The pilot lives in one
folder, readable by you only:

```text
/srv/pilot/                      chmod 700, outside any Git checkout
  libredi/                       the installation (install.sh --dir)
  cli/                           a clone of Libredi at the same release, for the command line:
                                 never `git add` or `git commit` in it
  flows/<flow>/                  the flows of the pilot: flow.yaml, mappings, ERP format
  inbound/<partner>/             copies of the files each partner sent the provider
  ours/<flow>/                   the files Libredi delivers, for the ERP (its side)
  theirs/<flow>/<date>/          copies of the files the provider delivered to the ERP (its side)
  to-partners/<partner>/         what Libredi would have sent the partner (CONTRL...)
  registries/                    the EDIFACT registries built from the UN/ECE directories
  pilot.yaml                     the flows of the pilot and their rules
  reports/                       the comparisons of each day
```

```bash
sudo mkdir -p /srv/pilot && sudo chown "$USER": /srv/pilot && chmod 700 /srv/pilot
cd /srv/pilot && mkdir -p flows inbound ours theirs to-partners registries reports
```

Then one folder per partner and per flow, made by you before the connectors start: they do not
create the folders they take files from or deliver into, and Docker would make a missing one
root's. For a partner `retail` and a flow `orders`:

```bash
mkdir -p inbound/retail ours/orders to-partners/retail
```

The services run as you (`LIBREDI_UID` in `libredi/.env`): the folders they read and write are
yours, which is what makes the connectors able to move a file once taken.

**Libredi**, with the [install script](install.md#install-with-the-script), checked against the
release's `SHA256SUMS`: no `--domain` and no `--sftp`, since nothing reaches it from outside.

<!-- x-release-please-start-version -->

```bash
sh install.sh --version v1.0.0-rc.1 --dir /srv/pilot/libredi
```

**The command line**, from a clone at the same release:

```bash
git clone --depth 1 --branch v1.0.0-rc.1 https://github.com/imapanda/libredi.git /srv/pilot/cli
cd /srv/pilot/cli && pnpm install --frozen-lockfile
alias libredi='pnpm --dir /srv/pilot/cli --filter @libredi/cli --silent libredi'
```

<!-- x-release-please-end -->

**The folders**, for the connectors, in `libredi/compose.override.yaml` (the file of your
changes, which upgrades keep), replacing its `services: {}`:

```yaml
services:
  connectors:
    volumes:
      - /srv/pilot/inbound:/srv/pilot/inbound
      - /srv/pilot/ours:/srv/pilot/ours
      - /srv/pilot/to-partners:/srv/pilot/to-partners
```

## Configuration

**The api**, for the commands of this page, with the first admin token that the install script
wrote. That token lasts 90 days: for a longer pilot, create another one before it ends (console,
**Tokens**) and use it in its place.

```bash
cd /srv/pilot
api=http://127.0.0.1:8080/api
(umask 077 && printf 'Authorization: Bearer %s\n' "$(cat libredi/first-admin-token)" >.auth)
post() { curl -sf -H @.auth -H 'content-type: application/json' -d "$2" "$api/$1"; }
```

**The registries** of the EDIFACT directories the partners use, built once from the UN/ECE files
([registry generator](registry-generator.md)), then given to the worker:

```bash
libredi registry build --out /srv/pilot/registries
cp /srv/pilot/registries/*.json /srv/pilot/libredi/config/registries/
(cd /srv/pilot/libredi && docker compose restart worker api)
```

**Each partner, in production.** In the pilot, Libredi runs the flows of the **production**
environment, which has partners and endpoints of its own ([console](console.md#partners)). Create
the partner there, with the identifiers it uses in its interchanges (the sender of their UNB): a
file whose sender is not one of the identifiers of the partner of its endpoint is refused
(`SENDER_NOT_PARTNER`). Then its endpoints, kind `local-folder`: the folder its copies come into,
the folder of what Libredi would send it back, and, per flow, the folder of Libredi's files for
the ERP:

```bash
partner=$(post environments/production/partners '{"name":"Retail",
  "identifiers":[{"scheme":"gln","qualifier":"14","value":"<its GLN>"}]}' | jq -r .id)
for e in retail-inbound retail-contrl; do
  post environments/production/endpoints \
    "{\"name\":\"$e\",\"kind\":\"local-folder\",\"partnerId\":\"$partner\"}"
done
post environments/production/endpoints '{"name":"erp-orders","kind":"local-folder"}'
```

Then the same, with the same names, in `environments/test`, where each flow is tried before it is
promoted: a promotion finds the partner and the endpoints of production by their names, and is
refused while one of them is missing there.

**The connectors**, in `libredi/config/connectors/connectors.json` ([connectors](connectors.md)):
the same endpoint names, each with its folder, where `"partner"` is the id of the partner **in
production** (`$partner` above), and an `intake` for production (`"environment": "production"`),
with a token of its own, for longer than the pilot:

```json
{ "name": "retail-inbound", "kind": "folder", "partner": "<the partner's id in production>",
  "folder": { "dir": "/srv/pilot/inbound/retail", "pattern": "*" }, "poll": { "interval": "1m" } },
{ "name": "erp-orders", "kind": "folder", "folder": { "dir": "/srv/pilot/ours/orders" } },
{ "name": "retail-contrl", "kind": "folder", "folder": { "dir": "/srv/pilot/to-partners/retail" } }
```

```bash
(umask 077 && post tokens '{"name":"pilot intake","role":"operator",
  "environments":["production"],"expiresInDays":120}' \
  | jq -r .secret >libredi/config/secrets/intake-token)
(cd libredi && docker compose up --detach --wait connectors)
```

Files picked up in `inbound/<partner>/` move to its `done/` folder once Libredi has recorded them.
The [install guide](install.md#first-partner-over-sftp) shows the same steps for a partner over
SFTP.

**Each flow**: written and tested as in [partner onboarding](partner-onboarding.md), imported into
test with its endpoints, run on test files, then **promoted** to production (console, the flow,
*Review and promote*), which checks the fixtures of its mappings first:

```bash
LIBREDI_API_TOKEN=$(cat libredi/first-admin-token) libredi flow import \
  "$PWD/flows/retail-orders/flow.yaml" --api http://127.0.0.1:8080/api --partner 'Retail' \
  --source retail-inbound --destination erp-orders --acknowledgements retail-contrl
```

**The pilot file**, `/srv/pilot/pilot.yaml`: the flows to compare, the folders of both sides, how
the files of a day are paired, and the rules of the pilot, each with its reason
([exit criteria](pilot-exit-criteria.md), "Every day"):

```yaml
reports: /srv/pilot/reports
timeZone: Europe/Paris
flows:
  - name: retail-orders
    flow: /srv/pilot/flows/retail-orders/flow.yaml
    ours: /srv/pilot/ours/orders
    theirs: /srv/pilot/theirs/orders
    pairBy: header.ORDER_NO
```

## Feeding the pilot

Every day, two copies come to the pilot machine, by whatever the provider and the ERP allow (an
export, a copy of their archive folders, `rsync` over SSH from a machine that receives them):

- **What the partners sent the provider**, each file as received, into `inbound/<partner>/`.
  Libredi takes them up in about two minutes (a file is taken once its size holds between two
  scans, one a minute) and processes them as it would in production. Copy each file once: a file Libredi
  already has is recognized by its content and gives no second message.
- **What the provider delivered to the ERP**, into `theirs/<flow>/<date>/`, one folder per day
  (`2030-10-15`). The files that Libredi delivers go into `ours/<flow>/` by themselves.

**The day of a file**: on Libredi's side, the day Libredi delivered it (the time of the file, in
the `timeZone` of `pilot.yaml`); on the provider's side, the folder it is in. So the partners'
files of a day come in on that day, before midnight, and the provider's before the comparison of
the next morning (06:30 below). Otherwise:

- A file late from the provider goes into the folder of its day, and that day is compared again
  (`libredi pilot day /srv/pilot/pilot.yaml --date 2030-10-15`).
- A partner's file copied late is delivered on the day it came in: once it is delivered, give
  Libredi's file its day (`touch -d '2030-10-15 12:00' ours/orders/<the file>`) and compare both
  days again.

## Every day

**The comparison of the day before**, by cron, each morning. Cron's `PATH` is short: give it the
folders of `node` and `pnpm` (`command -v node pnpm`). Nothing is mailed (an error of the command
can name a file): what it prints goes to a log of the pilot folder.

```text
PATH=<the folders of node and pnpm>:/usr/bin:/bin
MAILTO=""
30 6 * * * cd /srv/pilot && pnpm --dir /srv/pilot/cli --filter @libredi/cli --silent libredi pilot day /srv/pilot/pilot.yaml >>/srv/pilot/reports/cron.log 2>&1
```

It copies the files of the day of both sides into `reports/<date>/<flow>/`, compares them, and
writes `reports/<date>/summary.md` (counts and rules only), `summary.json` and the report of each
flow, which holds the values of the files: real data, read on the machine only. Its exit status
is 0 when every flow is identical, 1 when one differs, 3 when a flow could not be compared
([`libredi pilot day`](../packages/cli/README.md)).

- **Identical**: the count of working days in a row without a difference grows; criterion 5 needs
  10. A working day without a summary ends the count (the machine off, the cron job stopped, a
  run that failed: `reports/cron.log` says why): compare such a day afterwards, with `--date`.
- **A difference**: the report of the flow says which pair of files, and which field. It is fixed
  (the mapping, an override, the ERP format: a new version, tried in test, promoted) or explained
  and accepted in the log of differences, with its reason. The categories and what to do with
  each are in [what is done with a difference](pilot-exit-criteria.md#what-is-done-with-a-difference).
- **After a fix**, the day is compared again with Libredi's files of that day made again by the
  fixed flow, into a folder of the day, which the comparison takes instead of the files delivered
  then. The partners' files of that day are in `inbound/<partner>/done/`:

  ```bash
  mkdir -p ours/orders/2030-10-15
  for f in inbound/retail/done/<the files of that day>; do
    libredi convert "$PWD/$f" --flow "$PWD/flows/retail-orders/flow.yaml" \
      --registry "$PWD/registries" --output "$PWD/ours/orders/2030-10-15/$(basename "$f").csv"
  done
  libredi pilot day /srv/pilot/pilot.yaml --date 2030-10-15
  ```

  The days after show the fix as production runs it.
- **Only ours, only theirs**: a file one side has and the other has not (criterion 4): a copy
  missing, a file late ([Feeding the pilot](#feeding-the-pilot)), or a message Libredi refused.
  The console shows each message, and why it failed.
- **Not compared** (exit status 3): `summary.json` says why, most often a folder missing or a flow
  file that cannot be read. Fix it, and compare the day again with `--date`.

**The acknowledgements** (criterion 6): `pilot day` compares the files of the ERP only. The
CONTRLs Libredi would have sent are in `to-partners/<partner>/`; compare them by hand with those
the provider sent, for the same interchange: accepted or rejected, and the same errors
(`libredi inspect` shows both).

**The health of Libredi**, a glance each day: the console's **Messages** (failed ones first), the
dead-letter queues and the alerts ([operations](operations.md)). Keep the backups going
([backup](backup.md)).

## Stopping

- **A pause**: stop copying the files of both sides, and keep Libredi and the cron job running: a
  day without files neither counts nor ends the count of clean days. If Libredi is stopped too
  (`docker compose stop` in `/srv/pilot/libredi`), nothing is lost: the copies made meanwhile are
  taken up at the next start, and delivered that day; give them their day
  ([Feeding the pilot](#feeding-the-pilot)).
- **The end**: when the criteria hold, or when the pilot stops for good. Write the record of the
  end ([recording the end](pilot-exit-criteria.md#recording-the-end-of-the-pilot)), with the
  summary without real data for #162. The evidence (`reports/` and the log of differences) goes
  into one encrypted archive, with its key kept apart, for as long as the business needs it; then
  everything else goes: the tokens revoked (console, **Tokens**), `docker compose down --volumes`
  in `/srv/pilot/libredi` (the database and the gateway's volumes), everything in `/srv/pilot`
  (`.auth` and `libredi/data/` included), the backups of the pilot and their keys, and the images
  (`docker image prune -a`). On an encrypted disk, destroying its key is what makes the deletion
  final.

## Try it first

The whole kit, with the fictitious reference flow `examples/flows/orders-to-csv` of the clone,
before any real file: a fictitious distributor's order, as the partner would send it, and the CSV
the provider would have delivered for it. It runs in the **test** environment, so nothing needs a
promotion: the partner, its endpoints, the intake of the connectors and the flow are all in test.
In `/srv/pilot`, after [The machine](#the-machine) (with the folders `inbound/retail`,
`ours/orders` and `to-partners/retail`), with the registries of D.96A in `registries/` and
`libredi/config/registries/`, and the `post` of [Configuration](#configuration):

1. **The partner and its endpoints**, in test, with the GLN of the sample's sender:

   ```bash
   partner=$(post environments/test/partners '{"name":"Sample Retail",
     "identifiers":[{"scheme":"gln","qualifier":"14","value":"9520000000011"}]}' | jq -r .id)
   for e in retail-inbound retail-contrl; do
     post environments/test/endpoints \
    "{\"name\":\"$e\",\"kind\":\"local-folder\",\"partnerId\":\"$partner\"}"
   done
   post environments/test/endpoints '{"name":"erp-orders","kind":"local-folder"}'
   (umask 077 && post tokens '{"name":"connectors intake","role":"operator",
     "environments":["test"],"expiresInDays":365}' \
     | jq -r .secret >libredi/config/secrets/intake-token)
   ```

2. **The connectors**: `libredi/config/connectors/connectors.json` with the three endpoints of
   [Configuration](#configuration) (`"partner"` is `$partner`) and an `intake` for `test`
   (`"environment": "test"`), then `(cd libredi && docker compose up --detach --wait connectors)`.
3. **The flow**, imported into test:

   ```bash
   LIBREDI_API_TOKEN=$(cat libredi/first-admin-token) libredi flow import \
     "$PWD/cli/examples/flows/orders-to-csv/flow.yaml" --api http://127.0.0.1:8080/api \
     --partner 'Sample Retail' --source retail-inbound --destination erp-orders \
     --acknowledgements retail-contrl
   ```

4. **The copies of a day** (yesterday's, as cron compares the day before):

   ```bash
   day=$(TZ=Europe/Paris date -d yesterday +%F)
   cp cli/examples/flows/orders-to-csv/fixtures/po-0100.edi inbound/retail/
   mkdir -p theirs/orders/$day
   cp cli/examples/flows/orders-to-csv/fixtures/po-0100.orders.csv theirs/orders/$day/
   ```

   In about two minutes the order moves to `inbound/retail/done/`, its message is `delivered`
   in the console, and Libredi's CSV is in `ours/orders/`.
5. **The comparison**, with this `pilot.yaml`; Libredi's file is dated yesterday, as if it had
   come then:

   ```bash
   cat >pilot.yaml <<'EOF'
   reports: /srv/pilot/reports
   timeZone: Europe/Paris
   flows:
     - name: retail-orders
       flow: /srv/pilot/cli/examples/flows/orders-to-csv/flow.yaml
       ours: /srv/pilot/ours/orders
       theirs: /srv/pilot/theirs/orders
       pairBy: header.ORDER_NO
   EOF
   touch -d "$day 12:00" ours/orders/*
   libredi pilot day /srv/pilot/pilot.yaml --date "$day"; echo $?     # 0: identical
   cat reports/$day/summary.md
   ```

   One flow, one pair, identical: the kit works. Then delete what the try made, and start the
   real pilot from [The machine](#the-machine) (`cli/` and `registries/` hold no data, and can
   stay):

   ```bash
   (cd /srv/pilot/libredi && docker compose down --volumes)
   cd /srv/pilot && rm -rf libredi flows inbound ours theirs to-partners reports pilot.yaml .auth
   ```
