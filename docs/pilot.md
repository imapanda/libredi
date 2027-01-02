# Shadow pilot

How to run the shadow pilot ([#159](https://github.com/imapanda/libredi/issues/159)) on a machine
of your own: Libredi receives a copy of what the partners send the EDI provider, translates it as
it would in production, and, in [shadow mode](#shadow-mode), writes what it would have sent into
folders of that machine; every morning its files of the day before are compared with the
provider's. The provider stays the one the business relies on.
The pilot ends when the [exit criteria](pilot-exit-criteria.md) hold.

| Step | Section |
| --- | --- |
| Where the real data may and may not be | [Rules](#rules-for-real-data) |
| What keeps everything Libredi makes on the machine | [Shadow mode](#shadow-mode) |
| A private machine, its folders, Libredi and the command line | [The machine](#the-machine) |
| The registries, the partners, the endpoints and the flows | [Configuration](#configuration) |
| The copies of the provider's files, every day, and their day | [Feeding the pilot](#feeding-the-pilot) |
| The comparison of each morning, and what to do with a difference | [Every day](#every-day), and the [runbook](pilot-runbook.md) |
| Pausing, and ending the pilot | [Stopping](#stopping) |
| The whole kit, first, with fictitious data | [Try it first](#try-it-first) |

## Rules for real data

- **Only on the pilot machine**: a machine you control, with an encrypted disk. Never in a Git
  checkout, never on GitHub (no issue, no pull request, no attachment), never on a shared or
  development server. No AI assistant, coding agent or MCP client is given the folders of the
  pilot, nor run from them. Reports, logs (`docker compose logs`), screenshots of the console
  and fixtures made from real files are real data too: they stay on the machine.
- **Libredi sends nothing to anyone**: the installation runs in [shadow mode](#shadow-mode), from
  its first start to its last. No password, key or webhook secret of a real partner, mailbox or
  ERP is put on the machine: shadow mode reads none. And nothing is published beyond the
  machine: no `--domain`, `--sftp`, `LIBREDI_TLS_BIND` or `LIBREDI_SFTP_BIND`.
- **What leaves the machine is counts and decisions**: the summary of the end of the pilot in
  [#162](https://github.com/imapanda/libredi/issues/162), without a partner name, a number or a
  value taken from a file.
- **Backups** are encrypted to keys kept apart ([backup](backup.md)), on an encrypted disk or an
  offline medium you control, never on a shared server or a cloud service shared with
  development; the folders of the pilot are deleted when it ends ([Stopping](#stopping)).

## Shadow mode

Only the connectors send anything out of Libredi, so shadow mode is a setting of the connectors,
and of their process: nothing a flow, an endpoint, a partner or the console says can turn it off.
`compose.shadow.yaml` turns it on, `"shadow": true` in `connectors.json` confirms it, and then:

- **every delivery is written into a folder of the machine**,
  `shadow/<environment>/<endpoint>/<file name>`, whatever the kind of the endpoint: the files for
  the ERP, the interchanges and the CONTRLs for the partners, the mails, the webhooks and the
  alerts. The endpoint's server, mailbox, URL or own folder is not used, nor its secrets read.
  Nobody takes the files away: a name used again for another content gets a prefix, and both stay;
- **no partner's server and no mailbox is polled**: taking a file there would take it from the
  provider. Files come in as copies, by a folder of this machine, and a folder that is polled is
  emptied: never the provider's, the partner's or the ERP's own folder, nor a network mount of it;
- **the AS2 gateway stays off** ([AS2](as2-gateway.md)): it answers a message with a signed receipt,
  and the partner would take it as received. Leave `as2` out of `COMPOSE_PROFILES`, and keep
  `compose.as2.yaml` for a partner on AS2: what would be sent to it is then in the shadow folder
  like the rest, and its messages come in as copies, by a folder;
- **nothing else goes out**: no check of a partner's certificate or host key, and the test of an
  endpoint answers `SHADOW_MODE`. Should a path have been missed, the connectors refuse every
  connection to an endpoint (`DESTINATION_FORBIDDEN`), and their network leads nowhere.

The connectors start only when `compose.shadow.yaml` and `connectors.json` say the same, so losing
one of them (an upgrade, `.env` restored from a copy, a file written again) stops them, and
nothing is sent. `scripts/check-shadow.sh` says whether the mode holds, in what would start and in
what runs: exit status 0, or 1 with what is wrong. What remains yours is `compose.override.yaml`,
which is read last and can undo anything, and this installation's database, which no other
connectors may share: they would send its deliveries.

In the console, a message is `delivered` once its files are in the shadow folder. Every page says at
its top that nothing is sent, and the timeline of such a message that nobody received its files,
also once the mode is over. So the partners, the endpoints and the flows can be those production
will have, without their secrets: at the switch, they are what the pilot proved. The alerts of
Libredi are held back too: nobody is told of a failed message, so the glance at the console [each
day](#every-day) is what finds it. A shadow folder that is missing, or that cannot be written to,
stops the connectors at their start. The folder holds real data and is never emptied for you: watch
the disk, and delete it with the rest at the end ([Stopping](#stopping)).

What shadow mode does not hold back is Alertmanager, when you add `compose.monitoring.yaml`
([monitoring](monitoring.md)): it tells you, the operator, that the pilot's machine is unwell, by
the receivers you set. Its alerts can name an endpoint: then give the endpoints names that say
nothing of the partner, or leave the monitoring out of the pilot.

**Shadow mode is never turned off on the pilot's machine.** What is queued there, or failed and is
tried again, would go to the real ERP and the real partners, which the provider served already, and
every partner would switch at once. Production is another installation, empty at its start, where
each partner comes in its turn. `scripts/check-go-live.sh` refuses a go-live in shadow mode.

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
  shadow/production/<endpoint>/  what Libredi would have sent to each endpoint: the files for the
                                 ERP, the CONTRLs for the partners (its side)
  theirs/<flow>/<date>/          copies of the files the provider delivered to the ERP (its side)
  registries/                    the EDIFACT registries built from the UN/ECE directories
  pilot.yaml                     the flows of the pilot, their rules, and what its end is checked with
  differences.yaml               the log of differences: each one explained, by whom, agreed by whom
  reports/                       the comparisons of each day, and the report of the end
```

```bash
sudo mkdir -p /srv/pilot && sudo chown "$USER": /srv/pilot && chmod 700 /srv/pilot
cd /srv/pilot && mkdir -p flows inbound shadow theirs registries reports
```

Then one folder per partner, made by you before the connectors start: they do not create the
folders they take files from, and Docker would make a missing one root's. For a partner
`retail`:

```bash
mkdir -p inbound/retail
```

The services run as you (`LIBREDI_UID` in `libredi/.env`): the folders they read and write are
yours, which is what makes the connectors able to move a file once taken.

**Libredi**, with the [install script](install.md#install-with-the-script), checked against the
release's `SHA256SUMS`: no `--domain` and no `--sftp`, since nothing reaches it from outside. It
must be a release **after v1.0.0-rc.1**, which has no shadow mode:

<!-- x-release-please-start-version -->

```bash
sh install.sh --version v1.0.0-rc.1 --dir /srv/pilot/libredi
```

**The command line**, from a clone at the same release:

```bash
git clone --depth 1 --branch v1.0.0-rc.1 https://github.com/imapanda/libredi.git /srv/pilot/cli
cd /srv/pilot/cli && pnpm install --frozen-lockfile
alias libredi='node /srv/pilot/cli/packages/cli/src/main.ts'
```

<!-- x-release-please-end -->

Until that release is out, only the trial with fictitious files ([Try it first](#try-it-first)) can
be done, from `main`: clone without `--branch`, before the installation, then install with
`sh cli/scripts/install.sh --source /srv/pilot/cli --images edge --dir /srv/pilot/libredi`.

**The folders of the copies**, for the connectors, in `libredi/compose.override.yaml` (the file of
your changes, which upgrades keep), replacing its `services: {}`:

```yaml
services:
  connectors:
    volumes:
      - /srv/pilot/inbound:/srv/pilot/inbound
```

**Shadow mode**, before any partner, endpoint or flow: `compose.shadow.yaml` in `COMPOSE_FILE`,
before `compose.override.yaml`, and its folder, in `libredi/.env`; then `"shadow": true` in the
connectors' configuration:

```bash
cd /srv/pilot/libredi
docker compose down
sed -i 's/^\(COMPOSE_FILE=.*\):compose.override.yaml$/\1:compose.shadow.yaml:compose.override.yaml/' .env
sed -i 's|^LIBREDI_SHADOW_PATH=.*|LIBREDI_SHADOW_PATH=/srv/pilot/shadow|' .env
config=config/connectors/connectors.json
jq '. + {shadow: true}' "$config" >"$config.new" && mv "$config.new" "$config"
scripts/check-shadow.sh --before-start && docker compose up --detach --wait && scripts/check-shadow.sh
```

It must end with `OK: in shadow mode, nothing reaches anyone`. Run `scripts/check-shadow.sh` again
after each change of `.env`, `compose.override.yaml` or `connectors.json` and after each upgrade;
when it finds a problem, stop (`docker compose stop connectors`) until it is understood. An upgrade
with `install.sh --upgrade` keeps `compose.shadow.yaml` in `COMPOSE_FILE`.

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
(cd /srv/pilot/libredi && docker compose restart worker)
```

**Each partner, in production.** In the pilot, Libredi runs the flows of the **production**
environment, which has partners and endpoints of its own ([console](console.md#partners)). Create
the partner there, with the identifiers it uses in its interchanges (the sender of their UNB): a
file whose sender is not one of the identifiers of the partner of its endpoint is refused
(`SENDER_NOT_PARTNER`). Then its endpoints: the folder its copies come into (kind
`local-folder`), where Libredi would send its CONTRLs, and, per flow, where the files for the ERP
would go. The last two can be of the kind production will have; here they are folders too:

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
{ "name": "erp-orders", "kind": "folder", "folder": { "dir": "/srv/erp/in/orders" } },
{ "name": "retail-contrl", "kind": "folder", "folder": { "dir": "/srv/partners/retail/in" } }
```

The folders of the last two are those production would write to: in shadow mode they are not
used, and need not be there. What goes to `erp-orders` is in `shadow/production/erp-orders/`. An
endpoint with secrets names them as production will (`{"env": …}`, `{"file": …}`), without their
values being anywhere on the machine.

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
reports: reports
timeZone: Europe/Paris
log: differences.yaml
criteria:                              # what `libredi pilot report` computes the criteria with
  start: 2030-10-01                    # the first day whose files both sides have whole
  busiestWeekday: monday
  types: [ORDERS]
  partners:
    - { name: retail, exchanges: [ORDERS], inbound: inbound/retail }
flows:
  - name: retail-orders
    partner: retail
    flow: flows/retail-orders/flow.yaml
    ours: shadow/production/erp-orders
    theirs: theirs/orders
    pairBy: header.ORDER_NO
  - name: retail-contrls               # what Libredi would have sent the partner: EDIFACT messages
    partner: retail
    edifact: [CONTRL]
    ours: shadow/production/retail-contrl
    theirs: theirs/retail-contrl
```

`touch differences.yaml`, empty until the first difference. Paths are relative to the pilot file.

Each flow for the ERP delivers to an endpoint of its own: `libredi pilot` refuses two flows that read
the same files. Several flows for a partner may share its folders, each with its own types of
messages.

## Feeding the pilot

Every day, two copies come to the pilot machine, by whatever the provider and the ERP allow (an
export, a copy of their archive folders, `rsync` over SSH from a machine that receives them):

- **What the partners sent the provider**, each file as received, into `inbound/<partner>/`. Libredi
  takes them up in about two minutes (a file is taken once its size holds between two scans, one a
  minute) and processes them as it would in production. Copy each file once: a file Libredi already
  has is recognized by its content and gives no second message.
- **What the provider delivered to the ERP, and sent to the partners** (its CONTRLs, and the
  despatch advices, invoices and order responses of the pilot), into `theirs/<flow>/<date>/`, one
  folder per day (`2030-10-15`). The files that Libredi delivers go into
  `shadow/production/<endpoint>/` by themselves.

**The day of a file**: on Libredi's side, the day Libredi delivered it (the time of the file, in
the `timeZone` of `pilot.yaml`); on the provider's side, the folder it is in. So the partners'
files of a day come in on that day, before midnight, and the provider's before the comparison of
the next morning (06:30 below). Otherwise:

- A file late from the provider goes into the folder of its day, and that day is compared again
  (`libredi pilot day /srv/pilot/pilot.yaml --date 2030-10-15`).
- A partner's file copied late is delivered on the day it came in: once it is delivered, give
  Libredi's file its day
  (`touch -d '2030-10-15 12:00' shadow/production/erp-orders/<the file>`) and compare both days
  again.

## Every day

**The comparison of the day before**, by cron, each morning. Cron's `PATH` is short: give it the
folders of `node` and `pnpm` (`command -v node pnpm`). Nothing is mailed (an error of the command
can name a file): what it prints goes to a log of the pilot folder.

```text
PATH=<the folders of node and pnpm>:/usr/bin:/bin
MAILTO=""
30 6 * * * cd /srv/pilot && node cli/packages/cli/src/main.ts pilot day pilot.yaml >>reports/cron.log 2>&1
```

Give the full path of `node` (`command -v node`) when `reports/cron.log` says that cron does not
find it.

It copies the files of the day of both sides into `reports/<date>/<flow>/`, compares them, and
writes `reports/<date>/summary.md` (counts and rules only), `summary.json` and the report of each
flow, which holds the values of the files: real data, read on the machine only. Its exit status
is 0 when every flow is identical, 1 when one differs, 3 when a flow could not be compared
([`libredi pilot day`](../packages/cli/README.md)).

- **Identical**: the count of working days in a row without a difference grows; criterion 5 needs
  10. A working day without a summary ends the count (the machine off, the cron job stopped, a
  run that failed: `reports/cron.log` says why): compare such a day afterwards, with `--date`.
- **A difference**: `libredi pilot differences /srv/pilot/pilot.yaml` says in which document, and
  which field, and writes the entry of the log to fill in. It is fixed (the mapping, an override,
  the ERP format: a new version, tried in test, promoted) or explained and accepted, with its
  reason, and someone who agrees. What to do with each is in the
  [runbook](pilot-runbook.md#a-difference).
- **After a fix**, the day is compared again with Libredi's files of that day made again by the
  fixed flow, into a folder of the day, which the comparison takes instead of the files delivered
  then. Those go aside first, into a folder that is no day: the report lists the folders again, and
  a file of a day that no comparison has is not met. The partners' files of that day are in
  `inbound/<partner>/done/`:

  ```bash
  mkdir -p shadow/production/erp-orders/replaced shadow/production/erp-orders/2030-10-15
  find shadow/production/erp-orders -maxdepth 1 -type f \
    -newermt 2030-10-15 ! -newermt 2030-10-16 -exec mv -t shadow/production/erp-orders/replaced {} +
  for f in inbound/retail/done/<the files of that day>; do
    libredi convert "$PWD/$f" --flow "$PWD/flows/retail-orders/flow.yaml" \
      --registry "$PWD/registries" \
      --output "$PWD/shadow/production/erp-orders/2030-10-15/$(basename "$f").csv"
  done
  libredi pilot day /srv/pilot/pilot.yaml --date 2030-10-15
  ```

  The days after show the fix as production runs it.
- **Only ours, only theirs**: a file one side has and the other has not (criterion 4): a copy
  missing, a file late ([Feeding the pilot](#feeding-the-pilot)), or a message Libredi refused.
  The console shows each message, and why it failed.
- **Not confirmed** (exit status 1): something was not compared, a flow without files for instance,
  and the pilot file does not say why ([every
  day](pilot-exit-criteria.md#every-day-libredi-pilot-day)).
- **Not compared** (exit status 3): `summary.json` says why, most often a folder missing or a flow
  file that cannot be read. Fix it, and compare the day again with `--date`.

**The acknowledgements** (criterion 6) are a flow as the others, `edifact: [CONTRL]`: the CONTRLs
that Libredi would have sent are in `shadow/production/<the partner's endpoint>/`, and are paired
with the provider's by the interchange they answer.

**How far the pilot is**: `libredi pilot report /srv/pilot/pilot.yaml` computes the six criteria
from the days compared so far ([the report](pilot-exit-criteria.md#the-report)).

**The health of Libredi**, a glance each day: the console's **Messages** (failed ones first), the
dead-letter queues and the alerts ([operations](operations.md)). Keep the backups going
([backup](backup.md)).

## Stopping

- **A pause**: stop copying the files of both sides, and keep Libredi and the cron job running. Say
  so in the pilot file, at its top: `quiet: [{ date: 2030-10-15, reason: a pause }]`, one entry for
  each day. Such a day neither counts nor ends the count of clean days; without a reason, it ends
  it. If Libredi is stopped too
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
In `/srv/pilot`, after [The machine](#the-machine) (with the folder `inbound/retail`, and shadow
mode on) and the first two blocks of [Configuration](#configuration), which give `post` and the
registries of D.96A in `registries/` and `libredi/config/registries/`:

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

   Wait until Libredi has delivered it, about two minutes: the order moves to
   `inbound/retail/done/`, its message is `delivered` in the console, and Libredi's CSV is in
   `shadow/test/erp-orders/`, with its CONTRL in `shadow/test/retail-contrl/`.
5. **The comparison**, once `ls shadow/test/erp-orders/` shows the CSV, with this `pilot.yaml`;
   Libredi's file is dated yesterday, as if it had come then:

   ```bash
   cat >pilot.yaml <<'EOF'
   reports: /srv/pilot/reports
   timeZone: Europe/Paris
   flows:
     - name: retail-orders
       flow: /srv/pilot/cli/examples/flows/orders-to-csv/flow.yaml
       ours: /srv/pilot/shadow/test/erp-orders
       theirs: /srv/pilot/theirs/orders
       pairBy: header.ORDER_NO
   EOF
   touch -d "$day 12:00" shadow/test/erp-orders/*
   libredi pilot day /srv/pilot/pilot.yaml --date "$day"; echo $?     # 0: identical
   cat reports/$day/summary.md
   ```

   One flow, one pair, identical: the kit works. To see weeks of a pilot, with differences to find,
   [rehearse it](pilot-runbook.md#rehearse). Then delete what the try made, and start the
   real pilot from [The machine](#the-machine) (`cli/` and `registries/` hold no data, and can
   stay):

   ```bash
   (cd /srv/pilot/libredi && docker compose down --volumes)
   cd /srv/pilot && rm -rf libredi flows inbound shadow theirs reports pilot.yaml differences.yaml .auth
   ```
