# Libredi

[![CI](https://github.com/imapanda/libredi/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/imapanda/libredi/actions/workflows/ci.yml)
[![CodeQL](https://github.com/imapanda/libredi/actions/workflows/codeql.yml/badge.svg?branch=main)](https://github.com/imapanda/libredi/actions/workflows/codeql.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/imapanda/libredi/badge)](https://scorecard.dev/viewer/?uri=github.com/imapanda/libredi)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE)

**Open-source EDI gateway: receive, translate and send business messages, reliably.**

Libredi receives EDI messages from your trading partners, translates them into the
formats your ERP understands (CSV, JSON, XML…), and sends your own documents back the
other way. It is built as a set of Docker services that you can run yourself, for free.

> **Status: early design.** Nothing is usable yet. Follow the
> [roadmap](https://github.com/imapanda/libredi/milestones) and the
> [discussions](https://github.com/imapanda/libredi/discussions) to see where we are going.

## Why

Small and mid-sized companies often pay an EDI provider for every message they exchange
(orders, despatch advices, invoices…). The open-source alternatives exist but are hard to
configure. Libredi aims to be the simple, reliable one.

## Planned features

- **Formats**: UN/EDIFACT and EANCOM first, then ANSI X12; CSV, JSON and XML on the ERP side.
- **Transports**: SFTP/FTP folders, HTTP API, AS2, email; more later.
- **Reliability first**: every raw message archived, idempotent processing, retries,
  replay, acknowledgements (CONTRL, APERAK), full audit trail.
- **Environments**: separate test and production setups per partner, so you can validate
  a new flow before going live.
- **AI-assisted onboarding**: an MCP server that lets an AI assistant read a partner's
  specification sheet (message implementation guide) and draft the matching mapping.
- **Self-hosted or hosted**: run it on your own server with Docker Compose, or use a
  managed instance.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for how changes are proposed, checked and released, and
[SECURITY.md](SECURITY.md) to report a vulnerability privately.

## Third-party components

Libredi runs some proven open-source servers unmodified, as their own containers, under
their own licences ([ADR 3](docs/adr/0003-reuse-before-build.md)):

- **SFTPGo** serves file transfers over SFTP and FTPS (the `sftp-gateway` service). SFTPGo
  is by Nicola Murino and contributors, licensed under the GNU AGPL v3.0 with
  [additional terms](https://github.com/drakkan/sftpgo/blob/v2.7.6/NOTICE). Libredi is not
  affiliated with or endorsed by the SFTPGo project. Source code of the SFTPGo version in
  use: <https://github.com/drakkan/sftpgo/tree/v2.7.6>. See
  [the SFTP gateway](docs/sftp-gateway.md).

## License

Libredi is free software, licensed under the [GNU Affero General Public License v3.0](LICENSE).
