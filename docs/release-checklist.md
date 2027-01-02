# Release checklist

What a maintainer checks before and after merging the release pull request that release-please
keeps up to date ([CI/CD](ci-cd.md)). Merging it tags `vX.Y.Z` and publishes the GitHub Release:
the tag cannot be moved or deleted afterwards, so the checks come first.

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
- [ ] **What breaks**: [`accepted-breaks.yaml`](../packages/compatibility/accepted-breaks.yaml) lists
      what this release breaks since the last one, and the release notes say each of them, with
      what to do. From v1.0, a minor or a patch release has none that a user meets
      ([compatibility tests](../packages/compatibility/README.md)).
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

Releases are immutable once published, so their files are made before:

1. **Bundle** (Actions, *Run workflow* on `main`, version `vX.Y.Z`, approved in the environment
   `release`) at the commit to tag: its run is green, and its `headSha` is that commit
   (`gh run list --workflow bundle.yml`, then `gh run view <run> --json headSha`). If `main` moved
   since, run it again.
2. `gh run download <run> --name bundle-X.Y.Z --dir bundle`, then check what will be published,
   which cannot be changed afterwards: the signature of `SHA256SUMS`, the checksums, and the
   attestations ([CI/CD](ci-cd.md#the-files-of-a-release)):
   `cosign verify-blob --bundle bundle/SHA256SUMS.sigstore.json ... bundle/SHA256SUMS`,
   `(cd bundle && sha256sum --check SHA256SUMS)`,
   `gh attestation verify bundle/libredi-X.Y.Z.tar.gz --repo imapanda/libredi` (and `install.sh`).
3. `gh release create vX.Y.Z --target <the headSha> --notes-file notes.md bundle/*` (and
   `--prerelease` for `-rc.N`): it uploads the files to a draft, then publishes it.

## After merging

- [ ] The tag `vX.Y.Z` and the GitHub Release exist, with the notes and the four files of the
      bundle ([CI/CD](ci-cd.md#the-files-of-a-release)).
- [ ] **Fresh install of the release**: run [`install.yml`](../.github/workflows/install.yml) by
      hand with the version `vX.Y.Z`: it downloads the release and pulls its published images, on
      amd64 and arm64, as a user would (`scripts/install.sh --version vX.Y.Z`).
- [ ] **Upgrade between releases**: run it again with `upgrade_from` the previous release and
      `version` this one: the upgrade a user makes, release to release.
- [ ] The run of `images.yml` for the tag is green: the eight images are on GitHub Container
      Registry under `X.Y.Z` for amd64 and arm64, and
      `gh attestation verify oci://ghcr.io/imapanda/libredi-api:X.Y.Z --repo imapanda/libredi`
      passes ([CI/CD](ci-cd.md#verifying-an-image)), and the images can be pulled without a login
      ([visibility](ci-cd.md#visibility-of-the-packages)).
- [ ] **The baseline moves**: the release becomes what the compatibility tests compare with, in a pull
      request of its own ([how](../packages/compatibility/README.md#moving-the-baseline)).
- [ ] The release is announced in the discussions, with the upgrade notes.

## If something is wrong

A published tag is not moved. Fix forward: merge the fix, let release-please prepare the next
patch release, and say in the notes of the broken one which release replaces it.
