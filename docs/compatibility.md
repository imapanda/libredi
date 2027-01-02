# Compatibility

> Status: **proposed**, to be confirmed by the founder before v1.0.0. The choices that the code and
> the documentation did not already make are marked **Decision taken overnight (2027-01-01)**, and
> listed [at the end](#decisions-to-confirm).

What you can build on Libredi, and what an upgrade never takes away from under it: for the person
who runs an installation, for the one who writes its flows, and for the one who calls its api. The
[upgrade guide](upgrades.md) says how to run an upgrade; this page says what it may change.

## In short

From v1.0.0, versions follow [semantic versioning](https://semver.org/):

| A release | May | Never |
| --- | --- | --- |
| **Patch** (1.2.3 to 1.2.4) | Fix, and nothing else | Ask anything of you |
| **Minor** (1.2 to 1.3) | Add, and deprecate; migrate the database by itself; ask for a procedure, such as stopping the services, which its notes say | Make you change a file, a script, a flow, a dashboard or a setting that worked |
| **Major** (1 to 2) | Remove what was deprecated, and change a contract, with notes that say what to do for each | Lose what is stored, or remove something that no release had deprecated |

Two exceptions, which the release notes put first:

- **A security fix** may refuse what was accepted, in any release, when there is no other way.
- **A result that was wrong** is corrected: an amount read wrong, a file that the standard forbids.
  The notes say which, so that you can check the flows it touches.

Before v1.0.0, a release candidate may still break a contract: [what 1.0.0-rc.1's users must
change](upgrades.md#contracts-changed-since-100-rc1) is written down, and v1.0.0 starts the promise.

## What is stable

Everything in this table holds for a whole major version. "Adding" is always possible, so read what
you know and ignore the rest ([how to write what lasts](#write-what-lasts)).

| Contract | What you can rely on | What may change in a minor version |
| --- | --- | --- |
| **The REST api** ([`api.yaml`](../contracts/openapi/api.yaml)) | The operations, their parameters, the fields and statuses of their answers and what they mean; the least role and the environments each needs ([permissions](permissions.md)) | New operations, optional parameters and fields, new values in the enumerations of answers, lower roles. The text of `title`, `detail` and `message` |
| **Codes** ([validation errors](validation-errors.md), `error.code` of a message) | A code keeps its name and its meaning, and a case that has one keeps it | New codes, for what is not reported today. The text beside a code |
| **The MCP tools**, [remote](mcp-remote.md) and [local](mcp-local.md) | Their names, their inputs, and what each answers about | New tools and optional inputs. The descriptions and the form of the text, which are for the assistant to read, not for a program to parse |
| **The canonical documents** ([`canonical/v1`](../contracts/canonical/README.md)) | A valid document stays valid, and means the same. Version 1 stays, next to any later one, as long as a promoted mapping targets it | New optional properties. Never a new value in an enumeration: your mappings list them |
| **The files you write**: [flows](../contracts/flow/README.md), [mappings](../contracts/mapping/README.md), [ERP formats](../contracts/erp-formats/README.md), [overrides](../contracts/overrides/README.md), [retention](../contracts/retention/README.md) | A file that loads keeps loading, and gives the same output for the same input, byte for byte for an ERP file. A key you leave out keeps its default | New optional keys, which an earlier version refuses (of an overrides file, with a new `schemaVersion`) |
| **The configuration of the connectors** ([connectors](connectors.md)) | A file that loads keeps loading, and its endpoints keep running | New optional keys, which an earlier version refuses |
| **The settings**: `.env`, and the Compose files | The names of the variables and their defaults; the names of the services, of the volumes and of the profiles, which your `compose.override.yaml` uses; the names of the images | New variables with a safe default, or that `scripts/init-env.sh` adds. Limits of memory, the internal networks, everything else inside `compose.yaml`: change it in an override, never in the file |
| **The `libredi` program** ([CLI](../packages/cli/README.md)) and [the scripts of an installation](operations.md) | Commands, options and exit statuses; the fields of `--json` and their meaning, while its `schemaVersion` is the same | New commands, options and JSON fields. The text written for a person |
| **Metrics and alerts** ([observability](observability.md), [health dashboards](health-dashboards.md)) | The name, the type and the labels of a metric, the names of the shipped alerts | New metrics and alerts; a new label on a metric, so aggregate with `sum by (...)`; the thresholds of an alert |
| **The webhooks of the alerts** ([schema](../contracts/alerts/alert-event.schema.json)) and the signature of webhooks ([connectors](connectors.md)) | The fields, and how the signature is made | New fields, new kinds of alert |
| **What is stored**: messages, their files and history, flows, mapping versions, the audit log | Every later version reads what an earlier one stored. A message can be opened and replayed as long as the [retention](operations.md) keeps it, and a promoted mapping version is never edited | How it is stored. Going back is a [restored backup](upgrades.md#rolling-back), not a downgrade |

**The mapping engine.** A promoted mapping is frozen, the engine that runs it is not: a release may
carry a newer `jsonata`, which a minor version takes only when the fixtures of the reference flows
give the same output. Yours are checked by `libredi recheck`, which the
[upgrade guide](upgrades.md#running-an-upgrade) asks you to run first. That is why a mapping's
fixtures are worth the time: they are how Libredi knows what "the same output" is for you.

## What is not promised

These change in any release, without a note:

- **The database**: its tables, views and functions. Read and change what it holds through the api.
  A report that queries PostgreSQL itself will break.
- **What the services say to each other**: the jobs of the queues, and the interfaces of
  [the connectors](../contracts/openapi/connectors.yaml) and
  [the translator](../contracts/openapi/translator.yaml). They stay compatible from one version to
  the next only, so that the new version takes the jobs that the one before left in the queues
  ([contracts between services](upgrades.md#contracts-between-services)).
- **The console**: its pages, its addresses and its words. Automate with the api.
- **The logs**: their messages and fields ([observability](observability.md)). Alert on metrics.
- **The packages and modules of this repository** (`@libredi/...`, the Go code): they are parts of
  the services, private, and have no version of their own.
- **The layout of the archive** on the disk or in the bucket.
- **The images tagged `edge` and `sha-...`**, and `main`: what no release has.
- **What the documentation calls a proposal, a draft or an experiment**, until it stops saying so.

## How something goes away

**Decision taken overnight (2027-01-01).**

1. A **minor** version deprecates it: the release notes, the documentation and the contract
   (`deprecated: true` in `api.yaml`) say so, and what replaces it, which exists from that version
   on. What runs keeps running; where a service reads it (a setting, a key of a file), it writes a
   warning at start that names the replacement.
2. It works until the next **major** version, and for **six months at least** after the release that
   deprecated it: a major version that comes sooner still has it.
3. The **major** version that removes it lists it in its upgrade notes. What an operator can convert
   by command is converted by a command; a stored value is converted, or the
   [checks before an upgrade](upgrades.md#checks-before-an-upgrade) list it before anything stops.

## Versions of the documents and files

The files you write and the documents your mappings exchange carry their own version, which does not
move with the one of Libredi: `schemaVersion` or `formatVersion`, `1` everywhere today.

- **Within a version**, only what keeps every file valid, and its meaning: a new optional key.
- **A new version** lives next to the one before (`contracts/canonical/v2/` next to `v1/`). Libredi
  reads both: until the next major version at least, and a version of the canonical documents as
  long as a promoted mapping targets it.
- **Nothing is converted behind your back.** Moving a flow to a new version is a new version of its
  mapping, which passes its fixtures, then a promotion like any other.
- **A file says what it needs.** One that uses a key of 1.3 is refused by 1.2 and says which key: a
  misspelled key must never pass for a new one. Upgrade the installation first, then the files.

## Write what lasts

What the promise above asks of a client, so that an addition never breaks it:

- **Ignore the fields you do not know**, in an answer, a webhook or a JSON output.
- **Expect new values** in an enumeration of an answer, such as the action of an audit entry or the
  kind of an alert: handle the ones you know, and show the others as they are.
- **Switch on codes and statuses**, never on the text of a message.
- **Take ids and cursors as they come**: pass `nextCursor` back, do not build one or read into an
  id.
- **Send an `Idempotency-Key`** with what must not happen twice, even where it is optional.
- **Send what the contract says, and nothing else**: a parameter it does not list may be refused, or
  get a meaning later.
- **Give a script the least role it needs**, in the one environment it works in.
- **Keep your own changes in the files meant for them**: `.env`, the `config/` folder of an
  installation, `compose.override.yaml`. An upgrade replaces the others.

## How it is kept

The [compatibility tests](../packages/compatibility/README.md) run on every pull request. They take
the files of the last release from the Git history, run its example flows on the new code and
compare the contracts above with the new ones: a change that would break you fails until it is made
compatible, or until a maintainer accepts it in a reviewed file with its reason and its upgrade
note. What they do not see is the reviewers' to catch: a field that keeps its name and changes its
meaning, and the JSON of the commands other than `inspect` and `compare`. The database and the
archive that the last release wrote are read by the new api, message by message, and the new worker
runs the flows they hold, which must give the same files. The
[upgrade drill](upgrades.md#the-upgrade-drill) upgrades a real installation of it. If an upgrade
breaks something this page promises, it is a bug: [tell us](../SUPPORT.md).

## Decisions to confirm

**Decisions taken overnight (2027-01-01)**, each the more careful choice, for the founder to confirm
or change before v1.0.0:

| Decision | Why | Alternative |
| --- | --- | --- |
| A minor version may ask for a procedure, such as stopping the services; only a file or a script to change makes a major one | The [upgrade guide](upgrades.md#versions) said "a migration that needs a manual step" before, which would make a major version of each migration that is not rolling | Keep that wording: more major versions, or fewer such migrations |
| Any release may correct a result that was wrong, and its notes say which | Waiting for a major version would keep sending wrong amounts to partners | A setting that keeps the former result, for each correction |
| Something deprecated works until the next major version, and six months at least | A small team upgrades a few times a year and must find the time to change a flow. The [upgrade guide](upgrades.md#configuration) said one minor version for a setting, which is too short for a promise of semantic versioning | One minor version, as before 1.0 |
| The database is not a contract, and the api is the only way in | The schema still changes with every feature, and a report that reads it would freeze it | Publish a few read-only views, as a contract of their own |
| A new value in an enumeration of an answer is not a break, and one in a canonical document is | States and actions are data that grows ([rules for changes](upgrades.md#database-migrations)); the mappings of the users list the canonical values one by one | Treat both as breaks: each new audit action would wait for a major version |
| A metric may gain a label | It is how a metric becomes useful for several environments or partners | A new metric each time |
| A security fix may break a contract in a patch | Waiting for a major version would leave the hole open | Only in a minor version, with the hole announced |
| How long a major version gets fixes after the next one is not promised | There is one maintainer. To decide with the first 2.0 | Promise a number of months now |
