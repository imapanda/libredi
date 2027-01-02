# Documentation

| Document | Content |
| --- | --- |
| [Vision](vision.md) | Problem, principles, non-goals, first target user |
| [Architecture](architecture.md) | As built for the release candidate: services, queues and contracts, an inbound and an outbound message |
| [Roadmap](roadmap.md) | Milestones in order, with their epics |
| [Production readiness](production-readiness.md) | What the release candidate v1.0.0-rc.1 covers for a shadow pilot and a first production on one machine, what waits (AS2, e-invoicing, several machines), and what to read before relying on it |
| [Code of conduct](../CODE_OF_CONDUCT.md) | Contributor Covenant 3.0: how we behave with each other, how to report a problem privately on GitHub, what the maintainers do about it |
| [Tutorial: a first flow](tutorial-first-flow.md) | From a clean machine to an EDIFACT order converted to the CSV of an ERP with `libredi convert`, then reading and testing the mapping |
| [Shadow pilot](pilot.md) | The kit to run the shadow pilot on a machine of your own: where real data may be, the folders, feeding a copy of the provider's files, the comparison of each morning, stopping, and a try with fictitious data first |
| [Pilot runbook](pilot-runbook.md) | For the person who runs the pilot: the checks of day 0 and a rehearsal, the ten minutes of each morning, what to do with a difference, keeping real data off GitHub, when to stop |
| [Pilot exit criteria](pilot-exit-criteria.md) | When the shadow pilot with the current EDI provider ends (decided on 2026-12-04), how `libredi pilot report` computes it, and what is done with a difference |
| [Architecture decisions](adr/) | The decisions of the project, one file each, numbered in the order they were accepted |
| [AS2](as2-gateway.md) | For the operator: switching AS2 on, adding a partner, changing a certificate without an interruption, what a receipt proves, and the limits |
| [Permissions](permissions.md) | The role and the environments an API token needs for each operation of the api and each tool of the remote MCP server, written from the contract and checked by tests |
| [Threat model](threat-model.md) | Draft: assets, actors, trust boundaries, the controls on `main` and in review, the threats by service (STRIDE), and what to do first, by priority |
| [Security operations](security-operations.md) | For the operator: where each key and secret lives and who holds it, when and how to change each, and what to do when a token, a partner credential, a key or a partner account leaks |
| [Research: standards](research/standards.md) | EDIFACT, licensing constraints, message priorities, French e-invoicing |
| [Research: open source](research/open-source.md) | Bots EDI and alternatives, reusable building blocks, market |
| [Research: languages](research/languages.md) | Language per service, benchmarks, rewrite triggers |
| [Research: AS2 spike](research/as2-spike.md) | The Go AS2 prototype of the M8 interop gate, now the AS2 test partner: what it does, how it was tested, the risks |
| [Research: AS4 and Peppol](research/as4-peppol.md) | AS4 on the wire, what Peppol adds, what it asks of an operator, open-source implementations, the French reform |
| [Research: Factur-X](research/factur-x.md) | What the PDF with an XML inside asks for, the libraries, three options and a recommendation. Nothing is built |
| [Research: GitHub](research/github-setup.md) | GitHub features used by the project |
| [Install](install.md) | Production on one Linux machine: requirements, the install script, DNS and HTTPS, a first partner, backups, upgrades, troubleshooting |
| [Health dashboards](health-dashboards.md) | The Grafana dashboards, Prometheus alerts and scrape configuration of the repository, and the metrics they read |
| [Monitoring and alerts](monitoring.md) | Prometheus, Alertmanager and node_exporter on the machine (`compose.monitoring.yaml`): the receivers, the dead man's switch, what tells you what |
| [Upgrades and migrations](upgrades.md) | Policy: versions, supported upgrade paths, how to run an upgrade, and the rules changes follow (database migrations, contracts, configuration) |
| [Backup and restore](backup.md) | Back up and restore the database of the stack and the archive, with the checks the scripts make |
| [Disaster recovery](disaster-recovery.md) | The machine is lost: what to keep off it, the steps on a new one, what is lost, and the timed drill |
| [Development](development.md) | Build, test and run the repository: tooling, monorepo layout, images, Compose |
| [CI/CD](ci-cd.md) | What the CI checks on every pull request, the required checks, how images and releases are published, and the protection of `main` |
| [Partner overrides](partner-overrides.md) | The rules a partner changes in a directory (segments, elements, codes), and how the validator applies them |
| [Performance](performance.md) | The objectives of ADR 10, how they are measured, and what one machine carries |
| [Scaling](scaling.md) | Several replicas of a service: what they share, what each keeps for itself, when a change reaches them all, what happens when one dies; fairness between partners, the connections of PostgreSQL, when to add what, and how long a queue takes to drain after an outage |
| [Starting flows](starting-flows.md) | The messages a first production needs (orders in, order responses, despatch advices and invoices out, the supplier's side, CONTRL both ways) and the reference flow to start from for each |
| [Electronic invoices](e-invoicing.md) | From the INVOIC messages you send to UBL or CII files: what Libredi checks, what it leaves to you and your platform, how to set up the flow, what to do with a refused invoice |
| [Onboarding a partner](partner-onboarding.md) | From a partner's specification to a mapping that passes its tests, by hand or with an AI assistant, with the tools of today |
| [Release checklist](release-checklist.md) | What a maintainer checks before and after merging a release: CI, alerts, upgrade notes, fresh installs on amd64 and arm64, and how the release is cut |
| [Validation errors](validation-errors.md) | The error model of the EDIFACT validator: what an issue tells you, and the catalogue of codes with what each means and what to do |
| [X12 validation errors](x12-validation-errors.md) | The catalogue of codes of the X12 validator, with what each means and what to do |
| [Runbook](runbook.md) | One entry per alert, of Prometheus and in the app: what it means, how to confirm it, what to do, when it is resolved |
| [Failure modes](failure-modes.md) | What the api, the worker and the translator do when the database, the archive or another service refuses, hangs or stays down: the time limits, what waits, what you see, and the test of each case |
| [Operations](operations.md) | For the person who runs the pilot: daily checks, health and logs, alerts, queues and dead letters, failed messages, backups, upgrades, certificates, tokens, sealing keys, the daily comparison with the provider |
| [Go-live checklist](go-live-checklist.md) | What must hold before real partner traffic reaches an installation, and `scripts/check-go-live.sh`, which checks most of it |
| [Console](console.md) | The web console page by page: what each page is for, who sees it by role, and the usual actions |
| [Troubleshooting](troubleshooting.md) | What to do when installing, checking a file, testing a mapping, the local MCP server or the Compose stack goes wrong, from what you see |
| [Accessibility](accessibility.md) | What the automatic audit of the console checks on every change, and what a person checks before a release |
| [Registry generator](registry-generator.md) | How the EDIFACT definition registry is built from the official UN/ECE directories: download, checksums, offline mode, what is read |
| [Directories and subsets](directories.md) | Which UN/EDIFACT directory a partner uses, which ones Libredi reads, where the lines are in D.96A and in D.01B, and why EANCOM is not in the box |
| [Translator service](translator.md) | The stateless REST interface that runs mappings: one call, archive references, answers, settings, scaling |
| [Observability](observability.md) | Structured logs, metrics and traces of the services, and how to follow a message across them |
| [Local MCP server](mcp-local.md) | Using Libredi's read-only tools from Claude Code or Claude Desktop: setup, the four tools, privacy notes on partner data |
| [Connectors service](connectors.md) | What the connectors service does with its configuration: endpoints, files in through the intake, files out through `transport.deliver` jobs, replicas and shutdown |
| [Remote MCP server](mcp-remote.md) | Connecting an assistant to a running instance over HTTP with an API token: the tools that read everywhere and act in test, roles, untrusted content |
| [SFTP gateway](sftp-gateway.md) | How partners and the ERP exchange files over SFTP/FTPS through SFTPGo: users, storage, replicas, the upload hook, and SFTPGo's attribution terms |
| [Describing an ERP file](erp-files.md) | From a sample of a file your ERP writes or reads to its description: the draft that `libredi format propose` makes, what to settle in it, and a worked example for CSV, fixed width, XML and JSON |
| [Mapping reference](mapping-reference.md) | One page for writing and reviewing a mapping: the keys of the file, the kinds of field, the shape of the input, a JSONata cheat sheet for EDI, the sandbox |
