# Release checklist

What a maintainer checks before and after merging the release pull request that release-please
keeps up to date ([CI/CD](ci-cd.md#releases)), and how the release is then cut, by hand. A tag `v*`
cannot be moved or deleted, and a published release cannot be changed, so the checks come first.

## Before merging the release pull request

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
      contract, no long lock.
- [ ] **The mapping engine**: when the release changes `jsonata` in the catalog of
      `pnpm-workspace.yaml`, a promoted mapping version (frozen) may give another output on the
      new engine. Run `libredi recheck --api <url>` from the release candidate against an instance
      with real promoted mappings (the pilot's): every version must pass. The release notes tell
      operators to run it before upgrading ([upgrades](upgrades.md#running-an-upgrade)).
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
   gh run list --workflow bundle.yml --limit 1 --json databaseId,headSha,status
   ```

   `headSha` must be the commit of the release pull request. If it is not, `main` moved: stop, and
   release the later commit in its turn.
2. **Check them**: the signature of `SHA256SUMS`, the checksums and the attestations
   ([CI/CD](ci-cd.md#the-files-of-a-release)).

   ```bash
   gh run download <run> --name bundle-X.Y.Z --dir bundle
   cosign verify-blob --bundle bundle/SHA256SUMS.sigstore.json bundle/SHA256SUMS \
     --certificate-oidc-issuer https://token.actions.githubusercontent.com \
     --certificate-identity https://github.com/imapanda/libredi/.github/workflows/bundle.yml@refs/heads/main
   (cd bundle && sha256sum --check SHA256SUMS)
   gh attestation verify bundle/libredi-X.Y.Z.tar.gz --repo imapanda/libredi
   gh attestation verify bundle/install.sh --repo imapanda/libredi
   ```

3. **Tag that commit.** This starts `images.yml`, which builds, tests, signs and publishes the eight
   images under `X.Y.Z` (and, when it is not a pre-release, `X.Y`, `X` and `latest`).

   ```bash
   gh api repos/imapanda/libredi/git/refs -f ref=refs/tags/vX.Y.Z -f sha=<headSha>
   gh run list --workflow images.yml --branch vX.Y.Z --limit 1
   ```

4. **Wait for that run to be green.** If it fails for a passing reason, run its failed jobs again. If
   it cannot pass, do not publish: the tag stays, unused, and the fix is the next version.
5. **Publish**, with the notes of the changelog (`--prerelease` for `-rc.N`, which also keeps it from
   being the latest release, the one that `install.sh` takes without `--version`):

   ```bash
   gh release create vX.Y.Z --verify-tag --title "Libredi X.Y.Z" --notes-file notes.md bundle/*
   ```

6. **Tell release-please**, when the release pull request is its own: it prepares no other release
   while a merged one is marked as waiting.

   ```bash
   gh pr edit <release pull request> --remove-label "autorelease: pending" \
     --add-label "autorelease: tagged"
   ```

## After publishing

- [ ] The tag `vX.Y.Z` and the GitHub Release exist, with the notes and the four files of the
      bundle ([CI/CD](ci-cd.md#the-files-of-a-release)).
- [ ] **Fresh install of the release**: run [`install.yml`](../.github/workflows/install.yml) by
      hand with the version `vX.Y.Z`: it downloads the release and pulls its published images, on
      amd64 and arm64, as a user would (`scripts/install.sh --version vX.Y.Z`).
- [ ] **Upgrade between releases**: run it again with `upgrade_from` the previous release and
      `version` this one: the upgrade a user makes, release to release.
- [ ] The eight images are on GitHub Container Registry under `X.Y.Z` for amd64 and arm64, and
      `gh attestation verify oci://ghcr.io/imapanda/libredi-api:X.Y.Z --repo imapanda/libredi`
      passes ([CI/CD](ci-cd.md#verifying-an-image)), and the images can be pulled without a login
      ([visibility](ci-cd.md#visibility-of-the-packages)).
- [ ] The release is announced in the discussions, with the upgrade notes.

## If something is wrong

A tag is not moved. Fix forward: merge the fix, let release-please prepare the next release, and say
in the notes of the broken one which release replaces it (the notes of a published release can be
edited; its files and its tag cannot).
