# Release checklist

What a maintainer checks before and after merging the release pull request that release-please
keeps up to date ([CI/CD](ci-cd.md#releases)), and how the release is then cut, by hand. A tag `v*`
cannot be moved or deleted, and a published release cannot be changed, so the checks come first.

## Before merging the release pull request

- [ ] **The environment `release` has a required reviewer** (Settings, Environments), and the ruleset
      *Protect release tags* restricts who creates a tag `v*`. Without them, whoever can push can
      have a version signed: the workflows ask for an approval that nobody gives.
      `gh api repos/imapanda/libredi/environments/release --jq .protection_rules` must not be empty.
- [ ] **`main` is green**: the last run of CI on `main` passed, Compose acceptance test included
      (`scripts/smoke-compose.sh`: health, isolation, pgmq, a backup restored).
- [ ] **No open security alert**: CodeQL, Dependabot and the image scan of the CI have nothing
      open, or each open one is explained in an issue.
- [ ] **The changelog reads right**: every entry of the release pull request is understandable by
      an operator; a breaking change says what to do.
- [ ] **Upgrade notes**: when the release needs a step from the operator (a configuration, a
      migration that is not automatic, a PostgreSQL major version), the release notes say it,
      following the upgrade policy
      (`docs/upgrades.md`, #272).
- [ ] **Migrations** follow the rules of that page: none changed once merged, expand before
      contract, no long lock. And no number is free below the highest one, nor taken by a pull request
      that is still open: once the release is out, an installation refuses a migration older than
      the last one it applied.
- [ ] **The mapping engine**: when the release changes `jsonata` in the catalog of
      `pnpm-workspace.yaml`, a promoted mapping version (frozen) may give another output on the
      new engine. Run `libredi recheck --api <url>` from the release candidate against an instance
      with real promoted mappings (the pilot's): every version its flows run must pass. The release
      notes tell operators to run it before upgrading ([upgrades](upgrades.md#running-an-upgrade)).
- [ ] **Upgrade from the previous release** to the images of the candidate: run
      [`install.yml`](../.github/workflows/install.yml) by hand with `upgrade_from` the previous
      release (`vX.Y.Z`, downloaded as a user would) and `images` the last `sha-<commit>` of
      `main`, on amd64 and arm64: it installs the previous release, adds a partner, upgrades,
      and checks the partner, a backup restored as a check, and the upgrade. The upgrade drill
      ([upgrades](upgrades.md)) covers more data.
- [ ] **Fresh install of `main`**: the last run of
      [`install.yml`](../.github/workflows/install.yml) passed on **amd64** and **arm64** (a fresh
      machine, the install run twice, the first admin token, no secret printed). Run it by hand
      from the Actions tab if `main` changed since.
- [ ] **Reference flows against the real directories**: the tests run the flows of
      `examples/flows` against the hand-written registry of the corpus, not against UN/EDIFACT. Build
      the registries (`libredi registry build`), then convert the fixture of each flow with them
      (`libredi convert`, with the `--reference` and `--prepared-at` of its `flow.yaml` for an
      outbound flow): each must give its expected file, byte for byte.
- [ ] **Accessibility of the console**: the checks by a person of
      [the accessibility page](accessibility.md) (contrast in both themes, keyboard, screen
      readers, zoom) on the pages the release changes.
- [ ] **Documentation**: the install guide, the troubleshooting guide and the READMEs describe
      what the release does; nothing promises what does not exist.
- [ ] **No real data**: no partner file, registry built from the UN/ECE directories or secret in
      the repository (`scripts/check-derived-data.sh`, secret scanning).

## Cutting the release

Merge the release pull request, and nothing else until the tag exists: the tag goes on its commit,
so that the next changelog starts after it. Then, in this order, so that nobody can install a release
whose files or images are missing:

1. **The files.** They are made first, because a release cannot take a file once published. Run
   **Bundle** on `main` with the version, and approve it in the environment `release`:

   ```bash
   gh workflow run bundle.yml --ref main -f version=vX.Y.Z
   gh run list --workflow bundle.yml --limit 1 --json databaseId,headSha,createdAt,status
   ```

   It is the run you just started (`createdAt`), and its `headSha` is the commit to release. When it
   is not that of the release pull request, `main` moved in between: the release then also holds what
   was merged since (`git log --oneline <release pull request>..<headSha>`). Check that as you checked
   the rest, and write it in the notes by hand: no changelog will have it, as the next one starts
   after the tag.
2. **Check them**: the signature of `SHA256SUMS`, the checksums and the attestations
   ([CI/CD](ci-cd.md#the-files-of-a-release)).

   ```bash
   gh run download <run> --name bundle-X.Y.Z --dir bundle
   cosign verify-blob --bundle bundle/SHA256SUMS.sigstore.json bundle/SHA256SUMS \
     --certificate-oidc-issuer https://token.actions.githubusercontent.com \
     --certificate-identity https://github.com/imapanda/libredi/.github/workflows/bundle.yml@refs/heads/main \
     --certificate-github-workflow-repository imapanda/libredi \
     --certificate-github-workflow-trigger workflow_dispatch
   (cd bundle && sha256sum --check SHA256SUMS)
   for file in bundle/libredi-X.Y.Z.tar.gz bundle/install.sh; do
     gh attestation verify "$file" --repo imapanda/libredi \
       --signer-workflow imapanda/libredi/.github/workflows/bundle.yml \
       --source-ref refs/heads/main --source-digest <headSha>
   done
   ```

3. **Tag that commit.** This starts `images.yml`, which builds and tests the eight images, waits for
   your approval in the environment `release`, then signs and publishes them under `X.Y.Z` (and, when
   it is not a pre-release, `X.Y`, `X` and `latest`, unless they have a later version). If the tag is
   already there, somebody else made it: do not go on, nor approve its run, before you know why.

   ```bash
   gh api repos/imapanda/libredi/git/refs -f ref=refs/tags/vX.Y.Z -f sha=<headSha>
   gh run list --workflow images.yml --branch vX.Y.Z --limit 1 --json databaseId,headSha,status
   ```

4. **Wait for that run to be green**, then check that the eight images are those of that commit:

   ```bash
   for image in api connectors mcp postgres proxy translator web worker; do
     gh attestation verify "oci://ghcr.io/imapanda/libredi-$image:X.Y.Z" --repo imapanda/libredi \
       --signer-workflow imapanda/libredi/.github/workflows/images.yml \
       --source-ref refs/tags/vX.Y.Z --source-digest <headSha> || echo "STOP: $image"
   done
   ```

   If the run fails for a passing reason, run its failed jobs again. When you approve more than 7 days
   after the build, run all the jobs again: the digests it passes on are kept that long. If it cannot
   pass, do not publish: the tag stays, unused. Do step 6, and the fix is the next version, to prepare
   at once: until it is out, the guides on `main` name one that nobody can install.
5. **Publish**, with the notes of the changelog. `--prerelease` is for `-rc.N` only: without it, a
   candidate becomes the latest release, the one that `install.sh` takes without `--version`.

   ```bash
   gh release create vX.Y.Z --verify-tag --prerelease --title "Libredi X.Y.Z" \
     --notes-file notes.md bundle/*
   ```

   If an upload fails, a draft is left: delete it (`gh release delete vX.Y.Z`, never with
   `--cleanup-tag`), and run the command again.
6. **Tell release-please**, when the release pull request is its own: it prepares no other release
   while a merged one is marked as waiting, even one you gave up.

   ```bash
   gh pr edit <release pull request> --remove-label "autorelease: pending"
   ```

## After publishing

- [ ] The tag `vX.Y.Z` and the GitHub Release exist, with the notes and the four files of the
      bundle ([CI/CD](ci-cd.md#the-files-of-a-release)).
- [ ] **Fresh install of the release**: run [`install.yml`](../.github/workflows/install.yml) by
      hand with the version `vX.Y.Z`: it downloads the release and pulls its published images, on
      amd64 and arm64, as a user would (`scripts/install.sh --version vX.Y.Z`).
- [ ] **Upgrade between releases**: run it again with `upgrade_from` the previous release and
      `version` this one: the upgrade a user makes, release to release.
- [ ] The images can be pulled without a login ([visibility](ci-cd.md#visibility-of-the-packages)).
- [ ] The release is announced in the discussions, with the upgrade notes.

## If something is wrong

A tag is not moved. Fix forward: merge the fix, let release-please prepare the next release, and say
in the notes of the broken one which release replaces it (the notes of a published release can be
edited; its files and its tag cannot).
