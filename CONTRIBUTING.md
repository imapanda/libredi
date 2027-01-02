# Contributing to Libredi

Thanks for your interest! Libredi is in early design, so the most useful contributions right
now are ideas, feedback and real-world EDI requirements in
[Discussions](https://github.com/imapanda/libredi/discussions). Questions are welcome too:
see [SUPPORT.md](SUPPORT.md). [GOVERNANCE.md](GOVERNANCE.md) explains how decisions are made
and how to become a maintainer.

Everyone taking part in Libredi's issues, pull requests and discussions follows the
[code of conduct](CODE_OF_CONDUCT.md), which also says how to report a problem privately.

## Ground rules

- **No real partner data, ever.** Messages, logs and samples must be anonymized: company
  names, addresses, GLNs, prices and references. The repository is public. Fictitious GLNs have the
  prefix 952. If you work with real files, make the check of CI your pre-commit hook:
  `ln -s ../../scripts/check-real-data.mjs .git/hooks/pre-commit`.
- Security issues go through the [security policy](SECURITY.md), not public issues.
- Repository content is written in English.
- **Sign off every commit** with `git commit -s`. The `Signed-off-by:` line certifies the
  [Developer Certificate of Origin](https://developercertificate.org/): you wrote the change
  or have the right to submit it under the project licence (AGPL-3.0). There is no CLA
  ([ADR 9](docs/adr/0009-developer-certificate-of-origin.md)). The `DCO` check fails on a
  commit without a sign-off: see [Sign off your commits](#sign-off-your-commits).

## How a change reaches `main`

1. **Discuss first.** Open or pick an [issue](https://github.com/imapanda/libredi/issues)
   so that the approach is agreed before you spend time on code. A significant change starts
   as an RFC in Discussions instead ([how decisions are made](GOVERNANCE.md)).
2. **Branch.** Fork the repository (or create a branch if you have write access) and work
   on a topic branch. To bring in changes from `main`, merge it into your branch.
3. **Open a draft pull request** early. Its title must follow
   [Conventional Commits](https://www.conventionalcommits.org/):

   | Title                               | Meaning         | Release                  |
   | ----------------------------------- | --------------- | ------------------------ |
   | `feat: add EANCOM ORDERS parser`    | New feature     | minor                    |
   | `fix(sftp): retry on timeout`       | Bug fix         | patch                    |
   | `perf: stream large interchanges`   | Faster          | patch                    |
   | `feat!: rename mapping file format` | Breaking change | major (minor before 1.0) |

   Use `docs:`, `test:`, `refactor:`, `build:`, `ci:` or `chore:` for changes that users do
   not see: they stay in the history but not in the changelog.

   The title becomes the commit message on `main` and the changelog entry, so describe the
   change for a user, in lowercase, without a final period.
4. **Pass the checks.** Every pull request must pass the required checks (`CI result`,
   `PR title`, `DCO` and CodeQL, see [CI/CD](docs/ci-cd.md)) and have all review conversations
   resolved.
5. **Mark it ready for review.** A maintainer reviews it and squash-merges it.

Merged changes accumulate in a release pull request, which release-please keeps up to date; a
maintainer merges it, then cuts the release ([release checklist](docs/release-checklist.md)).

## Pull requests from outside

How a maintainer reviews a pull request from someone without write access to the repository,
which usually comes from a fork. Maintainers hold their own pull requests to the same rules.

### Who reviews and merges

- Only a maintainer ([GOVERNANCE.md](GOVERNANCE.md)) merges, after reading the whole diff and
  approving the pull request on GitHub. The ruleset does not require an approval yet, because the
  single maintainer cannot approve their own pull requests
  ([CI/CD](docs/ci-cd.md#repository-protection)), but a pull request from outside always gets one.
- [`CODEOWNERS`](.github/CODEOWNERS) names the reviewer of every path. The sensitive paths of the
  table below are listed one by one at its end, so that an owner added later for a directory
  never takes them over.
- Green checks are needed but are not enough: a pull request runs its own version of the
  workflows and of the checks. On a pull request that changes `.github/`, a green `CI result`
  proves nothing until the maintainer has read that change.
- Your commits need a DCO sign-off, not a cryptographic signature: `main` only accepts signed
  commits, and the squash commit that GitHub creates when merging is signed by GitHub.

### Before CI runs

GitHub waits for a maintainer to approve the workflow runs of a first-time contributor. Before
approving, the maintainer reads what CI would execute: the workflows and `.github/scripts`, the
`scripts` of each `package.json`, the tests and their fixtures, the Dockerfiles and Compose
files, the build configuration. CI runs that code with a read-only token and no secret, but it
still runs it. A pull request that downloads or runs something it does not explain, or adds an
opaque binary or minified file, is closed without running it. Dependabot's pull requests run
without that approval, with a read-only token and no Actions secret.

### Workflows never run with secrets on a pull request

- A pull request starts workflows only through `pull_request`. For a fork, its token is
  read-only and it receives no secret. `pull_request_target` and `workflow_run`, which run with write
  access and secrets on events a fork can cause, are not allowed.
- The jobs that publish (images, the documentation site, releases) run only on a push to `main`
  or on a tag of this repository, never on a pull request.
- Every workflow starts with `permissions: {}`, each job lists only what it needs (never
  `read-all` or `write-all`), and `actions/checkout` never keeps the token.
- Actions are pinned to a full commit SHA, and the repository refuses any other reference. The
  default token is read-only, and workflows cannot approve pull requests.

[`check-workflows.sh`](.github/scripts/check-workflows.sh), zizmor and actionlint check these
rules in `CI result` ([CI/CD](docs/ci-cd.md#conventions-enforced-by-the-workflows)).

### What each kind of change needs

| Change | What the review checks, on top of the usual tests and docs |
| --- | --- |
| Workflows, anything in `.github/` | Every line. Actions from known publishers, pinned. The fewest permissions. No untrusted value (`github.event.*`, branch names, titles) expanded inside `run:`: only through `env:`. No new secret. A change to a check is reviewed like the check itself. |
| Dockerfiles, `compose.yaml`, `infra/` | Base images pinned by digest. Nothing downloaded without a pinned version and a checksum. A service that runs as a non-root user, read-only or with limits keeps doing so. The image tests and the scan pass. |
| Dependencies: `package.json`, `pnpm-lock.yaml`, `go.mod`, `go.sum` | A new dependency is explained in the pull request: what it does that the current ones do not, a licence compatible with the AGPL-3.0, who maintains it. npm versions come from the catalog of `pnpm-workspace.yaml` and are at least 7 days old, and install scripts stay refused. The lockfile changes only as the manifests do. Dependency review passes (no known vulnerability of moderate severity or more). Version bumps are left to Dependabot. |
| Database migrations (`packages/db/migrations`) | One migration, numbered after the last one on `main`; a merged migration is never edited. No long lock or data loss on a large table: the [linter](packages/db/README.md#the-linter) passes, and each `lint: allow` gives its reason, with a measured time for a large table. The [upgrade notes](docs/upgrades.md). |
| Secrets, tokens, roles, `scripts/` (install, environment, tokens, backups, CI gates) | A security review against the [threat model](docs/threat-model.md), updated by the pull request if it moves a trust boundary. |
| The licence, the policies, the rules of the project | A maintainer's decision ([GOVERNANCE.md](GOVERNANCE.md)). |

## Sign off your commits

Add `-s` when you commit:

```bash
git commit -s -m "fix(sftp): retry on timeout"
```

Git appends a line such as `Signed-off-by: Ada Lovelace <ada@example.com>`. By adding it you
certify the [Developer Certificate of Origin](https://developercertificate.org/). In VS Code,
turn on the setting `git.alwaysSignOff`; commits made in GitHub's web editor are signed off
for you.

The `DCO` check looks at every commit of your pull request. Each one needs a `Signed-off-by:`
line whose e-mail is the e-mail of the commit's author (`git config user.email`); upper and
lower case do not matter. The line must be in the trailer block at the end of the message,
where `git commit -s` puts it. Merge commits and pull requests opened by bots (Dependabot,
release automation) are not checked.

### Fix a failed DCO check

The check lists the commits without a matching sign-off. Sign off all the commits of your
branch, then push again. Below, `origin` is the remote that points at `imapanda/libredi`; if
you cloned your own fork, that remote is usually called `upstream`.

```bash
git fetch origin
git rebase --signoff origin/main
git push --force-with-lease
```

To fix only the last commit:

```bash
git commit --amend --no-edit --signoff
git push --force-with-lease
```

The sign-off uses your current `user.name` and `user.email`, but the check compares it with the
e-mail of each commit's author. If the check still fails, some commits were made with another
e-mail: compare `git log --format='%h %ae' origin/main..HEAD` with `git config user.email`.
For your own commits, rewrite the author as well:

```bash
git rebase -f --exec 'git commit --amend --no-edit --reset-author --signoff' origin/main
git push --force-with-lease
```

## Running the checks locally

To set up the development environment (Node.js, pnpm, Go, Docker Compose) and run the code
checks (`pnpm verify`, Go tests, image and Compose smoke tests), see
[docs/development.md](docs/development.md). The documentation and workflow checks are below.

The CI tools all run without installing anything permanently. Where a version is given, it is
the one of [`ci.yml`](.github/workflows/ci.yml):

```bash
npx markdownlint-cli2 "**/*.md"
uvx typos@1.51.1
docker run --rm -v "$PWD:/check" -w /check mstruebing/editorconfig-checker:4.0.2
docker run --rm -v "$PWD:/repo" -w /repo lycheeverse/lychee --offline --include-fragments --no-progress "./**/*.md"
uvx zizmor@1.31.1 .
docker run --rm -v "$PWD:/repo" -w /repo rhysd/actionlint:1.7.12
bash .github/scripts/check-workflows.sh
```

Before you push, check your sign-offs the way the `DCO` check does (after `git fetch origin`):

```bash
bash .github/scripts/check-dco.sh origin/main HEAD
```

If you change the checker itself, run its tests with `bash .github/scripts/test-check-dco.sh`.
