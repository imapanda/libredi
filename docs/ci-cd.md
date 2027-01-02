# CI/CD

How changes are checked, merged and released, and how the repository is protected.

## Pipeline

```mermaid
flowchart LR
    pr["Pull request"] --> checks["Required checks<br/>CI result, PR title, DCO, CodeQL"]
    checks --> merge["Squash merge<br/>into main"]
    merge --> post["On main: CI, CodeQL,<br/>Scorecard"]
    merge --> edge["Images on GHCR<br/>tag edge"]
    merge --> rp["Release PR updated<br/>(release-please)"]
    rp -->|merged, by hand| bundle["Files of the release,<br/>signed, and tag vX.Y.Z"]
    bundle --> images["Images on GHCR<br/>tag X.Y.Z, signed"]
    images -->|by hand| release["GitHub Release"]
```

1. A contributor opens a pull request against `main`. Workflows run on every push to it.
2. The ruleset on `main` blocks the merge until the required checks pass, the branch is up to
   date with `main`, and every review conversation is resolved.
3. The pull request is squash-merged. Its Conventional Commit title becomes the commit message.
4. On `main`, release-please updates a release pull request with the next version and the
   changelog. Once it is merged, a maintainer makes the signed files, tags the commit, waits for its
   images, and publishes the release ([release checklist](release-checklist.md#cutting-the-release)).

## Workflows

| Workflow                                                      | Runs on                        | Purpose                                       |
| ------------------------------------------------------------- | ------------------------------ | --------------------------------------------- |
| [`ci.yml`](../.github/workflows/ci.yml)                       | pull requests, `main`          | Linting, services, images, Compose            |
| [`pr-title.yml`](../.github/workflows/pr-title.yml)           | pull requests                  | Conventional Commit title                     |
| [`dco.yml`](../.github/workflows/dco.yml)                     | pull requests                  | DCO sign-off of every commit                  |
| [`codeql.yml`](../.github/workflows/codeql.yml)               | pull requests, `main`, weekly  | CodeQL: workflows, TypeScript and Go          |
| [`scorecard.yml`](../.github/workflows/scorecard.yml)         | `main`, weekly                 | OpenSSF Scorecard and README badge            |
| [`release.yml`](../.github/workflows/release.yml)             | `main`                         | The release pull request                      |
| [`links.yml`](../.github/workflows/links.yml)                 | weekly                         | External links in the documentation           |
| [`image-scan.yml`](../.github/workflows/image-scan.yml)       | weekly                         | Vulnerabilities in the published images       |
| [`images.yml`](../.github/workflows/images.yml)               | images PRs, `main`, `v*` tags  | Images on amd64 and arm64, published to GHCR  |
| [`install.yml`](../.github/workflows/install.yml)             | install PRs, weekly, on demand | `scripts/install.sh` on a fresh machine       |
| [`bundle.yml`](../.github/workflows/bundle.yml)               | on demand, before a release    | The signed files of a release                 |
| [`staedi-oracle.yml`](../.github/workflows/staedi-oracle.yml) | nightly, on demand             | The EDIFACT engine against StAEDI             |
| [`upgrade.yml`](../.github/workflows/upgrade.yml)             | migrations, weekly, on demand  | The previous release upgraded to the change   |

`ci.yml` runs these jobs in parallel:

- **Markdown lint**: [markdownlint-cli2](https://github.com/DavidAnson/markdownlint-cli2),
  configured in `.markdownlint-cli2.yaml`.
- **Spelling**: [typos](https://github.com/crate-ci/typos), configured in `.typos.toml`.
- **EditorConfig**: [editorconfig-checker](https://github.com/editorconfig-checker/editorconfig-checker)
  enforces `.editorconfig` (UTF-8, LF, final newline, no trailing spaces).
- **Local links**: [lychee](https://github.com/lycheeverse/lychee) checks relative links and
  anchors, configured in `lychee.toml`.
- **Derived data**: `scripts/check-derived-data.sh` fails when Git tracks a UN/EDIFACT directory
  file or a registry built from one ([ADR 7](adr/0007-standards-licensing.md)). Unlike the jobs that
  wait for **Changes**, it runs on every pull request, because such a file can be committed
  anywhere in the tree.
- **actionlint**: [actionlint](https://github.com/rhysd/actionlint) checks workflow syntax,
  expressions and shell scripts.
- **zizmor**: [zizmor](https://github.com/zizmorcore/zizmor) audits workflow security.
- **Dependency review**: [dependency-review-action](https://github.com/actions/dependency-review-action)
  blocks a pull request that adds a dependency with a known vulnerability of moderate
  severity or higher. Its one exception, three advisories of `go-jose` v3 inside the proxy with
  no fixed version, is justified in `ci.yml` and in the
  [development guide](development.md#the-reverse-proxy-image).
- **Workspace**: [Biome](https://biomejs.dev/) over the whole repository, `scripts/check-pins.sh`
  ([versions to bump together](development.md#versions-to-bump-together)), then typecheck and tests
  of the shared packages, including the checks of the files in `contracts/`, of the Compose files,
  the scripts and the runbook, of the examples against the sample corpus, and the tokenizer tests
  against `samples/`. Among them, 400 seeds of the [simulation](../packages/simulation/README.md) of
  the message pipeline, always the same ones, so that a pull request fails for its own change only.
  Other seeds are for a longer run, by hand
  (`node packages/simulation/src/main.ts --from 1000000 --runs 1000000 --seconds 3600`); a nightly one
  would start from the number of its run, file what it finds, and is not enabled. This job runs on
  every pull request too: its tests read nearly the whole tree.
- **Changes** decides which of the jobs below have something to check, from the files of the
  pull request ([paths-filter](https://github.com/dorny/paths-filter)). The filtering is done
  in the jobs, not in the workflow's `paths`: a workflow that does not run never reports
  `CI result`, and the required check would block the merge. A manual run checks everything. See
  [Path filters](#path-filters). On a pull request that adds a migration, it also fails when
  another open pull request, draft or not, gives the same number to another file
  ([`check-migration-numbers.sh`](../.github/scripts/check-migration-numbers.sh)): one of the two
  takes the next free one.
- **Fuzzing** (EDIFACT and X12 engines): property-based fuzzing of the tokenizer, parser, serializer,
  validator and CONTRL, 20,000 seeded runs of each property, when an engine changes. A manual run
  takes a `fuzz-seed` and `fuzz-runs`. See [Performance](performance.md#fuzzing).
- **Performance** (engine against main): on a pull request that changes the engine, measures the
  engine of the base and of the pull request alternately on one runner (six times each) and fails when
  a throughput falls by more than 20 % in the median and the best run (a fall of 30 % is caught every
  time, one of 20 % about every other time) or a memory grows by more than 25 %, or when the pull
  request no longer has a metric the base has; the table goes to the summary of the run. See
  [Performance](performance.md#the-gate).
- **Service (api, worker, translator, mcp, web)**: one job per TypeScript service, run when the
  service, a package it is built or tested with, or a file its tests read changed. Typecheck,
  tests, build, then
  `scripts/smoke-image.sh`: build the image, run it read-only without capabilities, wait for
  its health check, check that it is not root and that `SIGTERM` stops it with exit code 0, then
  `scripts/scan-image.sh` on that same image (see "Image scan" below).
- **Service (connectors)**: the same for the Go service: the generated Go code, which includes the
  client of the api's intake by reference that the service calls, must be what
  `scripts/generate-go.sh` produces from `contracts/` (the job also runs when `contracts/openapi` or
  `contracts/jobs` changes), then `gofmt`, `go vet`, `go test -race`, then the image smoke test and
  the image scan.
- **Compose (3 workers)**: `scripts/smoke-compose.sh` starts PostgreSQL with pgmq, the five
  services and the proxy with `--scale worker=3`, and checks that everything is healthy, that
  no service publishes a host port, that the proxy routes work, that the translator cannot
  reach PostgreSQL and that a message goes through a pgmq queue. It also scans the two images
  of the stack that are not services: PostgreSQL, and the reverse proxy.
- **Observability (promtool, amtool, compose)**: `scripts/check-observability.sh` checks the alert
  rules and the scrape configuration of `infra/observability` with promtool, and the example
  configuration of Alertmanager with amtool, in the images that `compose.monitoring.yaml` pins,
  when they or those images change. See [Health dashboards](health-dashboards.md#checks).
- **CI result** waits for all of them and fails if any failed or was cancelled. A job that
  was skipped because nothing it checks changed counts as a success.

### Path filters

A job with a filter runs only when a file of its filter changes, so its tests must read no other
file: otherwise a change of that file merges green and breaks `main`, where the next pull request
meets it ([#619](https://github.com/imapanda/libredi/pull/619) bumped the images of two Compose files,
and neither the contract tests nor the console's, which read them, had run).

So each of these jobs begins with [`keep-paths.sh`](../.github/scripts/keep-paths.sh), which takes
out of its checkout every file that its filter does not name. A test, a build or an image that needs
another one fails at once, in the pull request that adds the need: **name the file in the filter**,
in the job `changes` of `ci.yml`. A test that passes when its file is absent still passes: compare
with something that must be there. **Changes** also checks that every pattern matches a file, and that
every job which waits for a filter keeps to it.

The `paths` of the other workflows (`images.yml`, `install.yml`, `e2e.yml`, `upgrade.yml`) are chosen
by what is worth their minutes, not by all that they read: these build every image, and run every
week or night too.

### End to end

[`e2e.yml`](../.github/workflows/e2e.yml) runs [`scripts/e2e-compose.sh`](../scripts/e2e-compose.sh)
by hand (**Run workflow**) and every night at 02:17 UTC, and on a pull request that changes the
scripts of the chain (`e2e/`), the backup scripts or the restore drill. It is not required to merge:
it builds every image and runs the whole chain with fictitious data, about fifteen minutes, too long
for each pull request.

- **#114**: an ORDERS the partner uploads over SFTP to SFTPGo becomes the expected CSV in the ERP's
  folder, and its message is `delivered`.
- **#115**: a despatch CSV from the ERP becomes a DESADV in the partner's folder, and the partner's
  CONTRL moves it to `acknowledged`.
- **#452**: the two flows are created through the api; the flow of orders is promoted to
  production, which runs its promoted mapping version only while test runs a new draft, and the
  new version once it is promoted too (`e2e/promotion.sh`).
- **The first production setup** (`e2e/pilot.sh`): two partners with servers of their own, one over
  SFTP (OpenSSH, its host key pinned) and one over FTP with TLS (its certificate checked), set up
  through the api as an operator does. With each, an order polled from its server and the CONTRL it
  asked for, and a despatch pushed there, which the partner's CONTRL acknowledges. Then a despatch
  the partner refuses, and its replay as the console sends it; an order with an error and its
  negative CONTRL; an interchange received again; a file of exactly the size limit (50 MiB) and one
  a byte larger; a partner at its daily limit; and the flows promoted to production, on
  endpoints of their own. It ends with the accounts: every file sent is one message, and the files
  the partners and the ERP hold are those the api recorded as delivered, byte for byte.
- **Three connectors replicas** (`E2E_REPLICAS=60`, `e2e/replicas.sh`, #109): a burst of 60
  orders dropped at once in the partner's folder, which three replicas of the connectors poll under
  their leases. Each order must be one message and one CSV, and the replicas' own counters, added
  up, must count each file received once and delivered once: a file two replicas polled would be
  counted twice, though the api records it once. PostgreSQL's advisory locks are sampled meanwhile:
  none held by two sessions, and the leases moved between replicas.
- **The restore drill** (`E2E_DRILL`, on unless unticked by hand): an encrypted, signed backup,
  every volume destroyed, a restore, the same data row for row and the same archive byte for byte,
  then a new order and despatch through the restored stack ([backup](backup.md#the-restore-drill)).

- **An assistant** (its own job and stack, every night and by hand): `e2e/assistant.sh` puts a partner
  in place through the tools of the MCP server alone, from its specification to orders in the ERP's
  folder ([remote MCP server](mcp-remote.md)).

The report, with the transitions of the messages, goes to the summary of the job. Run by hand
with a number in **measure**, it also measures the chain (`e2e/measure.sh`, see
[the first measurements](research/measurements-2026-12.md)). The chaos test of #101 runs by hand
only, `E2E_CHAOS=500 scripts/e2e-compose.sh`.

### Upgrade drill

[`upgrade.yml`](../.github/workflows/upgrade.yml) runs
[`scripts/upgrade-drill.sh`](../scripts/upgrade-drill.sh) every week, by hand (with **from**, a tag
or a commit), and on a pull request that adds a migration or changes a pre-upgrade check. The
previous release (the latest `v*` tag, or `6175c0b` until there is one) runs its own end-to-end
test, a job waits in a queue, and the commit's stack starts on the same volumes and archive, after a
backup. The messages and archive files of before must be unchanged, every migration applied, and the
job that waited delivered ([upgrades](upgrades.md#the-upgrade-drill)). About twenty minutes: two
versions are built.

### Container images

[`images.yml`](../.github/workflows/images.yml) builds the image of each service, the PostgreSQL
image and the reverse proxy **natively** on both architectures: a matrix of image × architecture on
`ubuntu-24.04` (amd64) and `ubuntu-24.04-arm` (arm64), with no emulation, which is slow and hides
what only fails on arm64. Each job:

1. checks that Docker runs on the architecture the job is named for;
2. builds the image with Buildx ([`build-image.sh`](../.github/scripts/build-image.sh)) and runs it
   as `ci.yml` does: `scripts/smoke-image.sh` for the five services and the console (read-only, no
   capabilities, healthy, not root, clean stop on `SIGTERM`), `scripts/smoke-postgres-image.sh` for
   PostgreSQL (accepts connections over TCP, and a message goes through a pgmq queue), and
   `scripts/smoke-proxy-image.sh` for the proxy (read-only, only `NET_BIND_SERVICE`, answers its
   health check, clean stop);
3. checks that the image is for that architecture, and writes its size in the summary of the job.

On the pull requests that can break a build on one architecture only (the Dockerfiles, `infra/caddy`,
`infra/postgres`, the smoke scripts, the scripts and the workflow itself, `.dockerignore`), every
Monday, and on demand, that is all it does, with a read-only token; a Dependabot update of a base
image therefore shows whether it has an arm64 variant. It is not part of `CI result`, and not a
required check: `ci.yml` keeps testing the amd64 image of what a pull request touches.

#### Publishing

On a push to `main` (except one that changes only documentation) and on a tag `v*`, the same jobs
then publish what they have just tested to GitHub Container Registry, with the `GITHUB_TOKEN` of the
run and no other secret. A **preflight** job runs first: it refuses a tag that is not a semantic
version, and a tag whose commit is not on `main`, before anything is built. The images of a tag then
wait for a maintainer in the environment `release`, as the [files of the
release](#the-files-of-a-release) do. Two settings go together there: required reviewers for that
environment, without whom the job passes at once, and a limit on who creates a tag `v*`, since a tag
runs the workflow of its own commit ([repository protection](#repository-protection)). The images of
`main` do not wait.

| Image                                  | From                                 |
| -------------------------------------- | ------------------------------------ |
| `ghcr.io/imapanda/libredi-api`         | `services/api/Dockerfile`            |
| `ghcr.io/imapanda/libredi-worker`      | `services/worker/Dockerfile`         |
| `ghcr.io/imapanda/libredi-translator`  | `services/translator/Dockerfile`     |
| `ghcr.io/imapanda/libredi-mcp`         | `services/mcp/Dockerfile`            |
| `ghcr.io/imapanda/libredi-web`         | `services/web/Dockerfile`            |
| `ghcr.io/imapanda/libredi-connectors`  | `services/connectors/Dockerfile`     |
| `ghcr.io/imapanda/libredi-postgres`    | `infra/postgres/Dockerfile`          |
| `ghcr.io/imapanda/libredi-proxy`       | `infra/caddy/Dockerfile`             |

1. **Build** (image × architecture, `packages: write`): after the smoke test, the image is built
   again from the cache of the tested build, so with the same layers, with an SBOM (SPDX, made by
   BuildKit) and a provenance attestation (SLSA, `mode=max`), and pushed **by digest**, without a
   tag. Docker's image store could not hold the attestations of the tested build, hence the second
   build; it takes seconds.
2. **Publish** (one job per image, once **every** build passed; `packages: write`, `id-token: write`,
   `attestations: write`): [`publish-image.sh`](../.github/scripts/publish-image.sh) joins the two
   architectures into one multi-architecture image with `docker buildx imagetools create`, under the
   tag of the commit or of the version only, with the OCI labels of the image, the version and the
   commit as annotations of the index (the registry shows the description). Then the image is
   **signed with cosign, keyless**: the certificate is issued by Sigstore to the identity of this
   workflow, through the OIDC token of the run, and the signature is logged in Rekor.
   [`actions/attest`](https://github.com/actions/attest) gives the index a signed **provenance
   attestation**, and the image of each architecture a signed **SBOM attestation**, stored on GitHub
   and pushed to the registry. Only then do the tags that move (`edge`; `X.Y`, `X`, `latest`) point
   to the index, so they never name an image that is not signed and attested.

GitHub Container Registry does not always serve a manifest right after it was pushed
([#463](https://github.com/imapanda/libredi/issues/463)), so `publish-image.sh` tries every call to
the registry again, six times over 45 seconds (each call at most 2 minutes), before the job fails,
and waits for a tag it moved to point to the new index. Before it is signed, the index read back
must hold, for each architecture, the very image that the build job pushed. `test-publish-image.sh`
checks all of it with a stand-in for `docker`.

**What runs in those builds is pinned by digest**, like the base images: BuildKit (with the
Dockerfile frontend it contains, so no Dockerfile has a `# syntax=` line, which would pull another
one by tag) and the scanner that writes the SBOM. Their versions, and that of the cosign image of
`install.sh`, are in [`.github/build-tools/Dockerfile`](../.github/build-tools/Dockerfile), a file that
is never built: Dependabot updates it with the base images. `scripts/check-pins.sh` fails when a
Dockerfile, `images.yml` or `install.sh` uses anything else.

**Two builds of a commit give the same image**, as long as Alpine has not published new packages in
between: the files of an image have the time of the commit at most (`SOURCE_DATE_EPOCH`,
`rewrite-timestamp`), and nothing in it records when it was built. So anyone can rebuild a release
and compare the images. What changes between two days is `apk upgrade`, which takes the security
fixes of the day, on purpose.

The tags come from [`image-tags.sh`](../.github/scripts/image-tags.sh), tested by
`test-image-tags.sh` in the same workflow:

| Git ref              | Tags                                              |
| -------------------- | ------------------------------------------------- |
| `main`               | `sha-<first 7 characters of the commit>`, `edge`  |
| `vX.Y.Z`             | `X.Y.Z`, `X.Y`, `X` (not when `X` is 0), `latest` |
| `vX.Y.Z-<pre>`       | `X.Y.Z-<pre>` only: a pre-release moves no tag    |

Any other tag is refused, so nothing is published under a name nobody chose. A running publication
is never cancelled; GitHub keeps one run waiting behind it and replaces it with a newer one, so runs
publish in the order of the commits and `edge` ends on the last one. A fork publishes nothing
(`github.repository` is checked). `latest`, `X` and `X.Y` never go back:
one that already has a later version keeps it, so the run of an earlier release can be started again,
and an older line can be fixed after a newer one. Starting again an old run of `main` does move `edge`
back, until the next push.

#### Verifying an image

With the [GitHub CLI](https://cli.github.com/), the provenance (that the image was built by this
workflow, from this repository, at this commit), then the SBOM of the image of one architecture,
whose digest `imagetools inspect` lists:

```sh
gh attestation verify oci://ghcr.io/imapanda/libredi-api:1.0.0 --repo imapanda/libredi
docker buildx imagetools inspect ghcr.io/imapanda/libredi-api:1.0.0   # the linux/amd64 digest
gh attestation verify oci://ghcr.io/imapanda/libredi-api@sha256:<digest> --repo imapanda/libredi \
  --predicate-type https://spdx.dev/Document/v2.3
```

With [cosign](https://docs.sigstore.dev/cosign/), the signature, for an image of a release tag
(for `edge`, the identity ends in `@refs/heads/main`):

```sh
cosign verify ghcr.io/imapanda/libredi-api:1.0.0 \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity https://github.com/imapanda/libredi/.github/workflows/images.yml@refs/tags/v1.0.0
```

The SBOM that BuildKit attached to each architecture can be read without a tool of ours:
`docker buildx imagetools inspect ghcr.io/imapanda/libredi-api:1.0.0 --format '{{ json .SBOM }}'`.
It lists the packages of the final image, so the Alpine packages, Node.js and, for the Go images,
the Go modules compiled in. The npm packages that esbuild bundled into a Node.js service are not
listed: `pnpm-lock.yaml` at the same commit is the list of them.

#### Visibility of the packages

The eight packages are **public**: anyone pulls the images without a login. They are linked to this
public repository by the `org.opencontainers.image.source` label, and the workflow of the
repository keeps its write access to them. Checked after the first publication, on 2026-12-11:
anonymous pulls of `edge` work for every image, and `gh attestation verify` and `cosign verify`
pass. A package that ever shows as private can only be made public by its owner, in its settings
on GitHub (**Package settings**, **Danger Zone**, **Change visibility**); no token of a workflow
can change it.

### Install

[`install.yml`](../.github/workflows/install.yml) runs
[`scripts/test-install.sh`](../scripts/test-install.sh) on amd64 and arm64: `scripts/install.sh` on
a fresh machine, a privileged Docker-in-Docker container with Docker Engine and Compose only. It
checks that the stack is healthy, that the first admin token answers `GET /api/tokens`, that a
second run changes neither `.env` nor the token, that a dry run changes nothing, that `.env` and the
token are readable by their owner only, and that no password or token of `.env` was printed.

- **Pull requests that touch the install** (the script, `init-env.sh`, the Compose files,
  `.env.example`, the Caddyfiles) and every Monday: this commit, with `--source --build`, so its
  images are built in the machine (about fifteen minutes). Not part of `CI result`.
- **By hand with a version** (`vX.Y.Z`): that release, downloaded and run from its published
  images, as a user installs it; a step of the [release checklist](release-checklist.md).
- **By hand with images** (`edge`, `sha-<commit>`): this commit's files with the published images
  of that tag, to try the images of `main` on a fresh machine before a release.
- **By hand with `upgrade_from`** (a tag of images): an upgrade test instead. It installs those
  images, adds a partner, then runs `install.sh --upgrade` to the images of `images` (or to this
  commit, built), and checks that the partner is still there, that a backup was taken, and that
  the upgrade completed. The upgrade drill of [upgrades](upgrades.md) covers more data.

The unit test of the script (`packages/service-kit/src/install.script.test.ts`, with stand-ins for
`docker` and `curl`) runs in **Workspace** on every pull request: options, prerequisites, dry run,
and the folders it refuses.

### The files of a release

A release carries the files that [`scripts/install.sh`](../scripts/install.sh) downloads, made
and signed by [`bundle.yml`](../.github/workflows/bundle.yml) with
[`bundle.sh`](../.github/scripts/bundle.sh), which **Workspace** tests on every pull request:

| File | What it is |
| --- | --- |
| `libredi-X.Y.Z.tar.gz` | The repository at the commit of the release (`git archive`): Compose files, Caddy files, scripts, examples, documentation |
| `install.sh` | `scripts/install.sh` at that commit |
| `SHA256SUMS` | The SHA-256 of both |
| `SHA256SUMS.sigstore.json` | The signature of `SHA256SUMS`: cosign, keyless, by `bundle.yml` on `main` |

Releases are **immutable once published**: no file can be added to one afterwards. So the files
are made first, by hand (**Actions**, **Bundle**, *Run workflow* on `main`, with the version), at
the commit the release will be tagged on, and attached when the release is created: `gh release
create` uploads them to a draft and publishes it only then ([release checklist](release-checklist.md)).
For the same reason, release-please never publishes (`skip-github-release`): its release would have
none of these files, and every `install.sh` without `--version` would look for them in vain.
The run also signs a provenance attestation of the archive and of `install.sh`, and checks the
signature and the checksums as `install.sh` does. Nothing is published by the workflow. Its job
runs in the environment `release`: with required reviewers set there, a maintainer approves each
run before it may sign, so that a write token alone cannot have a version signed.

`install.sh` checks the archive against `SHA256SUMS` before it uses a file of it, and `SHA256SUMS`
against its signature, pinned to the identity of `bundle.yml` on `main`. It then checks the signature
of each image, pinned to the identity of `images.yml` at the tag of the version, and runs the digests
it checked ([install](install.md#signatures)). To check the files by hand:

```sh
cosign verify-blob --bundle SHA256SUMS.sigstore.json SHA256SUMS \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity https://github.com/imapanda/libredi/.github/workflows/bundle.yml@refs/heads/main \
  --certificate-github-workflow-repository imapanda/libredi \
  --certificate-github-workflow-trigger workflow_dispatch
sha256sum --check SHA256SUMS
gh attestation verify libredi-1.0.0.tar.gz --repo imapanda/libredi
```

### DCO sign-off

[`dco.yml`](../.github/workflows/dco.yml) reports the check `DCO` ([ADR 9](adr/0009-developer-certificate-of-origin.md)).
It runs [`check-dco.sh`](../.github/scripts/check-dco.sh) on the commits of the pull request: every
commit except merge commits needs a `Signed-off-by:` line whose e-mail is the author's. Pull
requests opened by a bot from a branch of this repository (Dependabot, release automation) are
skipped, because a bot cannot certify the DCO; commits that a maintainer pushes onto such a branch
are not checked either. The checker fails closed: if it cannot read the commits, the check fails. It
is tested by [`test-check-dco.sh`](../.github/scripts/test-check-dco.sh), which the same job runs
first. Both scripts are taken from the base branch, not from the pull request, so a pull request
cannot weaken the check it is checked by; a change to the checker takes effect once merged. It is a
separate workflow so that `ci.yml` keeps a single required check; the ruleset requires `DCO` on its
own, pinned to GitHub Actions like the other required checks.

### Image scan

[`scripts/scan-image.sh`](../scripts/scan-image.sh) looks for known vulnerabilities in the image
of a service with [Grype](https://github.com/anchore/grype) (`api`, `worker`, `translator`, `mcp`,
`web`, `connectors`, `postgres` for the PostgreSQL image of `infra/postgres`, or `proxy` for the
reverse proxy of `infra/caddy`). It is the same script in CI and on a developer's machine, and it
only builds, or pulls a published image given as a second argument, and reads: **nothing is
pushed**.

- **What fails the build**: a vulnerability of severity *High* or *Critical* for which a fixed
  version of the package exists. One that nobody can fix yet (no fix, "won't fix", or an
  unknown state) and anything of a lower severity are counted in the table and do not fail:
  there is nothing to act on, or not urgently.
- **Where to read it**: a table of findings by severity goes to the log and to the summary of the
  job; when the build fails, it lists the packages, the vulnerabilities and the version that
  fixes them.
- **Which image**: in `ci.yml`, the image that `scripts/smoke-image.sh` has just built and run
  (`libredi/<service>:smoke`), so nothing is built twice. The scan is a step of the job of the
  service, hence part of `CI result`, and runs under the same path filters as the job.
- **Weekly**: [`image-scan.yml`](../.github/workflows/image-scan.yml) pulls the **published**
  images of the services, PostgreSQL and the proxy (`edge`, the last build of `main`) from GitHub
  Container Registry every Monday, on an amd64 and an arm64 runner, and scans them, because the
  database of vulnerabilities moves without any change of ours: the same image can pass on Friday
  and fail on Monday. Run it by hand
  from the Actions tab (*Run workflow*) with the tag of a release, such as `1.0.0`, to check what
  users of that release run. A failure of this run is the signal to update a base image or a
  package: the merge publishes a new `edge`, and a patch release a new version.
- **Grype is pinned**: the script downloads one version of the release (`GRYPE_VERSION`) and
  checks its SHA-256 against the value written in the script, one for each platform, before it
  runs it; a download that does not match is deleted and the build fails. The script does not use
  a third-party action, so there is nothing more to pin by SHA. To update Grype, change the
  version and the four checksums (the `checksums.txt` of the release lists them) in the same pull
  request.
- **The proxy** is the one container that faces the network, so it is held to the same rule: the
  image of Caddy on Docker Hub carried dozens of fixable high and critical vulnerabilities (the
  Alpine packages, and libraries compiled into the release binary), so
  [`infra/caddy/Dockerfile`](../infra/caddy/Dockerfile) builds Caddy from its sources with the
  versions of its libraries in `infra/caddy/go.mod`, on an Alpine that runs `apk upgrade`. The scan
  of that image is a step of the Compose job, and the pull requests that touch `infra/` run it.
- **What the images do about it**: the runtime stages run `apk upgrade --no-cache`, so that they
  carry the fixed packages of Alpine that were published after the base image, and the Node.js
  images remove npm, which the services never run and which carries its own dependencies.
- **Ignoring a finding**: if a vulnerability cannot be fixed at once, add it to
  [`.grype.yaml`](../.grype.yaml) with the reason and the date on which to look at it again.
  The summary says how many findings the file ignores, so a long list is visible. A change of
  `.grype.yaml` or of the script runs the scan of every image.

### StAEDI oracle

[`staedi-oracle.yml`](../.github/workflows/staedi-oracle.yml) has
[StAEDI](https://github.com/xlate/staedi) (Apache-2.0), an independent EDIFACT reader in Java, read
the sample corpus, the fixtures of the reference flows and the interchanges the engine builds, and
compares what it sees with the engine ([#53](https://github.com/imapanda/libredi/issues/53); the
README of [`packages/edifact`](../packages/edifact/README.md#staedi-as-an-oracle) has the results
and the differences accepted with their reasons).

- **Nightly and on demand, never in a pull request**: it is not a job of `ci.yml`, so it does not
  slow the checks of a pull request down and is not part of `CI result`. Run it by hand from the
  Actions tab (*Run workflow*) after a change of the engine, or locally with
  `scripts/staedi-oracle.sh` (needs Docker).
- **Pinned**: the JDK image is pinned by digest and runs without network; the StAEDI jar comes from
  Maven Central and is checked against its SHA-256 in the script. Dependabot does not update
  either: change the version and the checksum, or the digest, in the script in one pull request.
- **A failure** is a difference that
  [`known-differences.json`](../packages/edifact/oracle/known-differences.json) does not explain,
  or an explained one that no longer happens. The table of both verdicts goes to the summary of the
  run.

### Adding a job

Add the job to `ci.yml` and list it in the `needs` of `ci-result`. If it runs only for some files,
give it a filter in `changes` and `keep-paths.sh` as its first step ([path filters](#path-filters)).
Branch protection only requires `CI result`, so the ruleset does not change. For a new service, see
"One image per service" in the [development guide](development.md), and add its image to the
matrices of `images.yml` and `image-scan.yml` and to `build-image.sh`. Still to come: per-service
benchmarks.

## Conventions enforced by the workflows

- **Actions are pinned to a full commit SHA**, with the version in a comment. Dependabot
  updates them weekly, grouped, after a 7-day cooldown. The repository refuses unpinned actions.
- **Least privilege.** Every workflow starts with `permissions: {}` and each job asks only for
  what it needs. `actions/checkout` never persists credentials.
- **No `pull_request_target` or `workflow_run`.** Workflows never run untrusted code with
  write access or secrets.
- **Checked without exceptions.** zizmor reports the rules above, but a comment can silence
  it. [`check-workflows.sh`](../.github/scripts/check-workflows.sh) checks them again in the
  `zizmor` job, with no way to switch a rule off, after
  [`test-check-workflows.sh`](../.github/scripts/test-check-workflows.sh) has tested it. A pull
  request can change both scripts and `ci.yml`, so they catch mistakes; the review of `.github/`
  ([CONTRIBUTING.md](../CONTRIBUTING.md#pull-requests-from-outside)) stops malicious changes.
- **Superseded runs are cancelled** on pull requests, never on `main`.

## Repository protection

Ruleset **Protect main** (default branch):

- changes only through pull requests, squash merge only, conversations resolved;
- required checks: `CI result`, `PR title`, `DCO`, all from GitHub Actions, on an up-to-date
  branch;
- required CodeQL results: no new alert of high or critical severity;
- signed commits, linear history, no force push, no deletion; nobody can bypass these rules.

Ruleset **Protect release tags** (`v*`): tags cannot be moved or deleted, and creating one is to be
restricted too, before the next release ([checklist](release-checklist.md)). Releases are also immutable
once published.

Repository settings: secret scanning with push protection, Dependabot alerts and security
updates, private vulnerability reporting, read-only `GITHUB_TOKEN` by default, SHA pinning
required for actions, and approval required before running workflows from first-time
contributors' forks.

The maintainer cannot approve their own pull requests, so no approval is required for now. A
pull request from outside is still approved by a maintainer before it is merged
([review rules](../CONTRIBUTING.md#pull-requests-from-outside)). When other maintainers join,
require one approval from a code owner (`.github/CODEOWNERS`, which lists the sensitive paths
one by one).

## Releases

Versions follow [Semantic Versioning](https://semver.org/). `release-please-config.json` says how
release-please picks the next one from the commits since the last release:

- **Until 1.0.0**, `"versioning": "prerelease"` and `"prerelease": true` give the next release
  candidate (`1.0.0-rc.2`), whatever the commits: without them, one breaking change after
  `1.0.0-rc.1` would propose `2.0.0-rc.1`.
- **For 1.0.0**, set `"prerelease": false`: the release pull request becomes `1.0.0`. Reword by hand
  the pages that speak of a release candidate (`git grep -n "release candidate"`): the marks below
  change the number only.
- **After it**, remove `versioning`, `prerelease-type` and `prerelease`: a breaking change is then a
  major version, a feature a minor one, a fix a patch.

To see what it would propose, without writing anything: `npx release-please@17 release-pr --dry-run
--token "$(gh auth token)" --repo-url imapanda/libredi --target-branch <pushed branch>`. It reads the
configuration of that branch. **To correct an entry of the changelog** whose commit is merged, add a
`BEGIN_COMMIT_OVERRIDE` block to the description of its pull request
([release-please](https://github.com/googleapis/release-please#how-can-i-fix-release-notes)).

The release that `README.md`, `docs/install.md` and `docs/pilot.md` install is between
`x-release-please` marks: the release pull request updates it, and `scripts/check-pins.sh` fails
when it is not the last release.

The release job authenticates as a GitHub App, because pull requests opened with the default
`GITHUB_TOKEN` do not trigger workflows: the release pull request would never get its
required checks. Until the App is configured, the job is skipped. To set it up:

1. Create a GitHub App on the owner account (Settings, Developer settings, GitHub Apps):
   no webhook, repository permissions **Contents**, **Issues** and **Pull requests** set to
   *Read and write*, installable only on this account.
2. Install it on this repository only.
3. Generate a private key.
4. In the repository settings, add the variable `RELEASE_APP_CLIENT_ID` (the App's client ID)
   and the secret `RELEASE_APP_PRIVATE_KEY` (the content of the `.pem` file).
