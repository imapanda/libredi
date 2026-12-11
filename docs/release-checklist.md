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
- [ ] **Upgrade from the previous release**, on a scratch machine: install the previous version,
      put some data in, back up, upgrade to the release candidate (`main`), check that the data is
      there and the stack healthy. (Manual until an upgrade test runs in CI.)
- [ ] **Fresh install** with `scripts/install.sh --version main` on a new **amd64** server and a
      new **arm64** server: the script finishes and `/api/healthz` answers.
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

## After merging

- [ ] The tag `vX.Y.Z` and the GitHub Release exist, with the notes.
- [ ] `scripts/install.sh --version vX.Y.Z` on a fresh server installs the tagged version.
- [ ] The run of `images.yml` for the tag is green: the eight images are on GitHub Container
      Registry under `X.Y.Z` for amd64 and arm64, and
      `gh attestation verify oci://ghcr.io/imapanda/libredi-api:X.Y.Z --repo imapanda/libredi`
      passes ([CI/CD](ci-cd.md#verifying-an-image)). The first time, each package is set to public
      by its owner ([why](ci-cd.md#visibility-of-the-packages)).
- [ ] The release is announced in the discussions, with the upgrade notes.

## If something is wrong

A published tag is not moved. Fix forward: merge the fix, let release-please prepare the next
patch release, and say in the notes of the broken one which release replaces it.
