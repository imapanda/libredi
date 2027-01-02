# @libredi/compatibility

Checks that what the last release promised still holds. People build on Libredi: scripts against its
api, flows and mappings in their own repositories, dashboards on its metrics, an assistant on its
MCP tools. The tests of this package read the files of the last release from the Git history, run
them on the code of this checkout, and fail on whatever breaks one of those people, unless somebody
accepted the break, with a reason and a note for the users. What is promised, and for how long, is
in [the compatibility policy](../../docs/compatibility.md).

## What is compared

| Contract | How |
| --- | --- |
| The api ([`contracts/openapi`](../../contracts/openapi/api.yaml)), and the interfaces of the connectors and the translator | Operations, parameters, statuses and media types that go; fields that go, narrow or become required in a request; fields that go, widen or become optional in an answer; a higher role, or another environment, for a token |
| The canonical documents, the formats of flows, mappings, ERP files, overrides and retention, the registries, the jobs of the queues | A document that the schema accepted and no longer accepts, or that means something else because a default moved. For the canonical documents, a new value of an enumeration too ([why](../../contracts/canonical/README.md#versioning)) |
| The webhook of the alerts | What Libredi writes: a field that goes, widens or becomes optional |
| The example flows, mappings and EDIFACT samples of the release, and the examples of its contracts | Run by `libredi convert`, `test` and `inspect`, with the options of the release: the same files byte for byte, the same documents, the same errors. The flows are also imported into a running api, and pass the gate of the promotion |
| The MCP tools, local and remote | Tools that go; their inputs, as those of a request |
| The `libredi` program | Commands, options and exit statuses that go; what `inspect --json` and `compare --json` write |
| The configuration of the connectors | The files of the release load, every key it knew is still one, and no mailbox is left off (in Go: [`release_test.go`](../../services/connectors/internal/service/release_test.go)) |
| What a release stored | The rows of its database and the files of its archive, after the migrations: the api of today reads them all, and the worker runs the flows they hold, with the same result ([below](#what-a-release-stored)) |
| Metrics, alerts, settings of `.env` and Compose, scripts, error codes | Names that go: a metric or one of its labels, an alert, a setting or its default, a service, a volume, a profile or an image of Compose, an option of a script, a code |

Two comparisons run:

- **against the release** of [`baseline.json`](baseline.json): all of the above;
- **against `main` before the change**, for everything that is read without running it: what no
  release has yet is used all the same, by the console, the other services and whoever runs `main`.
  In the CI it is the first parent of the commit checked; on your machine, where your branch left
  `origin/main`.

A new operation, field, tool, option, setting or metric never fails: only what someone relies on and
no longer finds does.

## What a release stored

`src/generated/data.sql` and `src/generated/archive.json` are what the last release writes: the rows
of its database and the files of its archive, after an order, a despatch and its CONTRL, a flow
promoted to production, a duplicate, a file refused, a replay, a stored secret and a revoked token.
Everything in them is fictitious.
Two tests load them on the schema of that release and apply the migrations it did not have:

- [`stored-data.test.ts`](../../services/api/src/storage/stored-data.test.ts) reads everything
  through the api of today: each message with its history, its documents and its files, the
  configuration, the tokens, the audit log. Every answer must follow the contract;
- [`stored-flows.test.ts`](../../services/worker/src/runtime/stored-flows.test.ts) sends the same
  files again: the worker of today runs the flows and the mapping versions as they were stored, and
  must give the same files, byte for byte but for the references.

They run with the other tests on PostgreSQL (`scripts/test-database.sh`).

The [upgrade drill](../../docs/upgrades.md#the-upgrade-drill) upgrades a whole installation, and
takes twenty minutes: this is its quick part, for every pull request that touches the api or the
database.

## When a test fails

It lists what breaks, one line each, such as
`contracts/openapi/api.yaml: request NewApiToken.role: is now required`.

1. **Make the change compatible**, if you can: an optional field with a default, a second name
   beside the first, a new version of the format ([contracts](../../contracts/README.md#rules)).
2. **Otherwise, accept the break** in [`accepted-breaks.yaml`](accepted-breaks.yaml): the lines as
   the test wrote them, why, and the note of the documentation that tells the users what to do,
   usually in [the upgrade guide](../../docs/upgrades.md). The reviewer sees the break there.
   - `unreleased: true` when only the comparison with `main` sees it: no release had it, so it needs
     no note.
   - `issue: <link>` when the break is a defect that is being fixed: the entry may outlive it.

An accepted break that is no longer one fails too, so that the file says what an upgrade really
meets.

For the connectors' configuration, the accepted breaks are in the Go test itself.

## Moving the baseline

Each release, a candidate included, becomes the baseline once it is published, in a pull request of
its own ([release checklist](../../docs/release-checklist.md)):

```bash
git fetch origin tag vX.Y.Z
git worktree add --detach ../libredi-release vX.Y.Z
pnpm --dir ../libredi-release install --frozen-lockfile
pnpm --filter @libredi/compatibility capture vX.Y.Z ../libredi-release
```

Then, for what the release stores: its services run from their sources, on its PostgreSQL in a
container (Docker; about a minute):

```bash
pnpm --filter @libredi/compatibility capture-data ../libredi-release
```

The first command writes `baseline.json`, what only running the release shows
(`src/generated/programs.json`: the inputs of the MCP tools, the help of the program, its JSON) and
the copies of the connectors' files. The keys of the connectors' configuration come from their own
test, in the same checkout (1.0.0-rc.1 did not have it yet):

```bash
(cd ../libredi-release/services/connectors && LIBREDI_CAPTURE_KEYS=/tmp/keys.txt \
  go test -run KeysOfTheLastRelease ./internal/service)
mv /tmp/keys.txt services/connectors/internal/service/testdata/release/keys.txt
```

Last, `git worktree remove ../libredi-release`, empty `accepted-breaks.yaml` and set its `since`,
empty the accepted list of `release_test.go`, and run the tests: nothing should break.

## Limits

- The comparison of schemas proves, it does not guess: what it cannot prove compatible, such as
  another pattern, is listed for a person to read. The other way round, random pairs of schemas
  check against Ajv that what it lets through is compatible
  ([`json-schema.test.ts`](src/json-schema.test.ts)).
- It lets through a new optional property of an object that was open: a name that the contract does
  not define is not promised.
- A default written where there was none passes: it usually says what the code did already. Say so
  in the review when it does not.
- It does not see a field that keeps its name and its type and changes its meaning, nor the JSON of
  the commands other than `inspect` and `compare`: these are the reviewer's to catch.
- A code is looked for by its name in all the sources: one that no case gives any more, and that
  some code still names, passes. Only the codes that the documentation names count.
- Metrics, settings, script options and codes are read from the sources by their usual form (a
  metric registered by its literal name, `--option)` in a `case`).
