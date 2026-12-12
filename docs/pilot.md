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
| The copies of the provider's files, every day | [Feeding the pilot](#feeding-the-pilot) |
| The comparison of each morning, and what to do with a difference | [Every day](#every-day) |
| Pausing, and ending the pilot | [Stopping](#stopping) |
| The whole kit, first, with fictitious data | [Try it first](#try-it-first) |

## Rules for real data

- **Only on the pilot machine**: a machine you control, with an encrypted disk. Never in a Git
  checkout, never on GitHub (no issue, no pull request, no attachment), never on a shared or
  development server, never in a chat with an assistant. The folders of the pilot are outside the
  clone of Libredi, and the clone never holds a real file.
- **Libredi sends nothing to anyone**: during the pilot, every endpoint is a folder of the pilot
  machine. No endpoint names a real partner's server, a real mailbox or the real ERP: the
  provider keeps doing that.
- **What leaves the machine is counts and decisions**: the summary of the end of the pilot in
  [#162](https://github.com/imapanda/libredi/issues/162), without a partner name, a number or a
  value taken from a file.
- **Backups** are encrypted to keys kept apart ([backup](backup.md)), and the folders of the
  pilot are deleted when it ends ([Stopping](#stopping)).

## The machine

A Linux machine (amd64 or arm64) with Docker Engine 28 or later, 2 vCPUs and 4 GiB of memory
([requirements](install.md#requirements)), and, for the command line, Git, Node.js 26.13.1 and
pnpm 12.15.0 ([command line](install.md#command-line)). The pilot lives in one folder, readable by
you only:

```text
/srv/pilot/                      chmod 700, outside any Git checkout
  libredi/                       the installation (install.sh --dir)
  cli/                           a clone of Libredi at the same release, for the command line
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

The services run as you (`LIBREDI_UID` in `libredi/.env`): the folders they read and write are
yours, which is what makes the connectors able to move a file once taken.

**Libredi**, with the [install script](install.md#install-with-the-script), checked against the
release's `SHA256SUMS`: no `--domain` and no `--sftp`, since nothing reaches it from outside.

```bash
sh install.sh --version v1.0.0-rc.1 --dir /srv/pilot/libredi
```

**The command line**, from a clone at the same release:

```bash
git clone --depth 1 --branch v1.0.0-rc.1 https://github.com/imapanda/libredi.git /srv/pilot/cli
cd /srv/pilot/cli && pnpm install --frozen-lockfile
alias libredi='pnpm --dir /srv/pilot/cli --filter @libredi/cli --silent libredi'
```

**The folders**, for the connectors, in `libredi/compose.override.yaml` (the file of your
changes, which upgrades keep), replacing its `services: {}`; then
`docker compose up --detach --wait connectors` in `/srv/pilot/libredi`:

```yaml
services:
  connectors:
    volumes:
      - /srv/pilot/inbound:/srv/pilot/inbound
      - /srv/pilot/ours:/srv/pilot/ours
      - /srv/pilot/to-partners:/srv/pilot/to-partners
```

## Configuration

**The registries** of the EDIFACT directories the partners use, built once from the UN/ECE files
([registry generator](registry-generator.md)), then given to the worker:

```bash
libredi registry build --out /srv/pilot/registries
cp /srv/pilot/registries/*.json /srv/pilot/libredi/config/registries/
(cd /srv/pilot/libredi && docker compose restart worker)
```

**Each partner**, with the identifiers it uses in its interchanges (the sender of their UNB): a
file whose sender is not one of the identifiers of the partner of its endpoint is refused
(`SENDER_NOT_PARTNER`). Then, per partner and per flow, the endpoints: the folder its copies come
into, the folder of Libredi's files for the ERP, and the folder of what it would send back. The
same names go in the api (kind `local-folder`) and in `libredi/config/connectors/connectors.json`
([connectors](connectors.md)):

```json
{ "name": "retail-inbound", "kind": "folder", "partner": "<the partner's id>",
  "folder": { "dir": "/srv/pilot/inbound/retail", "pattern": "*" }, "poll": { "interval": "1m" } },
{ "name": "erp-orders", "kind": "folder", "folder": { "dir": "/srv/pilot/ours/orders" } },
{ "name": "retail-contrl", "kind": "folder", "folder": { "dir": "/srv/pilot/to-partners/retail" } }
```

Files picked up in `inbound/<partner>/` move to its `done/` folder once Libredi has recorded them.
The connectors record them through the api with a token of their own: in the pilot, Libredi runs
the flows of the **production** environment, so that token is for production
(`"environments":["production"]`), and so is the `intake` of `connectors.json`. The
[install guide](install.md#first-partner-over-sftp) shows these steps for a partner over SFTP.

**Each flow**: written and tested as in [partner onboarding](partner-onboarding.md), imported into
test with its endpoints, run on test files, then **promoted** to production, which uses the same
endpoint names:

```bash
LIBREDI_API_TOKEN=$(cat ~/libredi-admin-token) libredi flow import "$PWD/flows/retail-orders/flow.yaml" \
  --api http://127.0.0.1:8080/api --partner 'Retail' \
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
  Libredi takes them up within a minute and processes them as it would in production. Copy each
  file once: a file Libredi already has is recognized by its content and gives no second message.
- **What the provider delivered to the ERP**, into `theirs/<flow>/<date>/`, one folder per day
  (`2030-10-15`). The files that Libredi delivers go into `ours/<flow>/` by themselves.

A file late from the provider goes into the folder of its day, and that day is compared again
(`libredi pilot day /srv/pilot/pilot.yaml --date 2030-10-15`).

## Every day

**The comparison of the day before**, by cron, each morning:

```text
30 6 * * * cd /srv/pilot && pnpm --dir /srv/pilot/cli --filter @libredi/cli --silent libredi pilot day /srv/pilot/pilot.yaml
```

It copies the files of the day of both sides into `reports/<date>/<flow>/`, compares them, and
writes `reports/<date>/summary.md` (which cron mails: counts and rules only),
`summary.json` and the report of each flow. Its exit status is 0 when every flow is identical, 1
when one differs, 3 when a flow could not be compared ([`libredi pilot day`](../packages/cli/README.md)).

- **Identical**: the count of working days in a row without a difference grows; criterion 5 needs
  10.
- **A difference**: the report of the flow says which pair of files, and which field. It is fixed
  (the mapping, an override, the ERP format: a new version, promoted, then the day compared again)
  or explained and accepted in the log of differences, with its reason. The categories and what to
  do with each are in [what is done with a difference](pilot-exit-criteria.md#what-is-done-with-a-difference).
- **Only ours, only theirs**: a file one side has and the other has not (criterion 4): a copy
  missing, a file late, or a message Libredi refused. The console shows each message, and why it
  failed.

**The health of Libredi**, a glance each day: the console's **Messages** (failed ones first), the
dead-letter queues and the alerts ([operations](operations.md)). Keep the backups going
([backup](backup.md)).

## Stopping

- **A pause**: stop copying files in, or `docker compose stop` in `/srv/pilot/libredi`; nothing is
  lost, and the files copied in meanwhile are taken up at the next start. The days of a pause
  have no files: they neither count nor break the run of clean days.
- **The end**: when the criteria hold, or when the pilot stops for good. Write the record of the
  end ([recording the end](pilot-exit-criteria.md#recording-the-end-of-the-pilot)), with the
  summary without real data for #162. Then keep the evidence (`reports/`, the log of differences)
  as long as the business needs it, encrypted, and delete the rest: `docker compose down --volumes`
  in `/srv/pilot/libredi` (the database), then the folders of `/srv/pilot` and the backups of the
  pilot.

## Try it first

The whole kit, with the fictitious reference flow `examples/flows/orders-to-csv` of the clone,
before any real file: a fictitious distributor's order, as the partner would send it, and the CSV
the provider would have delivered for it. It runs in the test environment, so nothing needs a
promotion. In `/srv/pilot`, after [The machine](#the-machine), with the registries of D.96A in
`libredi/config/registries/`:

1. **The partner and its endpoints**, in the api, with the GLN of the sample's sender:

   ```bash
   api=http://127.0.0.1:8080/api
   (umask 077 && printf 'Authorization: Bearer %s\n' "$(cat libredi/first-admin-token)" >.auth)
   post() { curl -sf -H @.auth -H 'content-type: application/json' -d "$2" "$api/$1"; }
   partner=$(post environments/test/partners '{"name":"Sample Retail",
     "identifiers":[{"scheme":"gln","qualifier":"14","value":"9520000000011"}]}' | jq -r .id)
   for e in retail-inbound retail-contrl; do
     post environments/test/endpoints "{\"name\":\"$e\",\"kind\":\"local-folder\",\"partnerId\":\"$partner\"}"
   done
   post environments/test/endpoints '{"name":"erp-orders","kind":"local-folder"}'
   (umask 077 && post tokens '{"name":"connectors intake","role":"operator",
     "environments":["test"],"expiresInDays":365}' | jq -r .secret >libredi/config/secrets/intake-token)
   ```

2. **The connectors**: `libredi/config/connectors/connectors.json` with the three endpoints of
   [Configuration](#configuration) (`"partner"` is `$partner`) and an `intake` for `test` with the
   token above, then `(cd libredi && docker compose up --detach --wait connectors)`.
3. **The flow**, imported into test:

   ```bash
   LIBREDI_API_TOKEN=$(cat libredi/first-admin-token) libredi flow import \
     "$PWD/cli/examples/flows/orders-to-csv/flow.yaml" --api http://127.0.0.1:8080/api \
     --partner 'Sample Retail' --source retail-inbound --destination erp-orders \
     --acknowledgements retail-contrl
   ```

4. **The copies of a day** (yesterday's, as cron compares the day before):

   ```bash
   day=$(date -d yesterday +%F)
   cp cli/examples/flows/orders-to-csv/fixtures/po-0100.edi inbound/retail/
   mkdir -p theirs/orders/$day
   cp cli/examples/flows/orders-to-csv/fixtures/po-0100.orders.csv theirs/orders/$day/
   ```

   Within a minute the order moves to `inbound/retail/done/`, its message is `delivered` in the
   console, and Libredi's CSV is in `ours/orders/`.
5. **The comparison**, with a `pilot.yaml` whose flow is `cli/examples/flows/orders-to-csv`,
   `ours/orders` and `theirs/orders`, paired by `header.ORDER_NO`; Libredi's file is dated
   yesterday, as if it had come then:

   ```bash
   touch -d "$day 12:00" ours/orders/*
   libredi pilot day /srv/pilot/pilot.yaml; echo $?     # 0: identical
   cat reports/$day/summary.md
   ```

   One flow, one pair, identical: the kit works. Then delete what the try left
   (`docker compose down --volumes` in `libredi/`, the files of the folders, `.auth`) and start
   the real pilot.
