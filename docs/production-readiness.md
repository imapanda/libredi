# Production readiness

What the release candidate **v1.0.0-rc.1** covers, what it does not, and what to read before
relying on it. It is made for a **shadow pilot**: Libredi runs next to the EDI provider it would
replace, on the same files, until the [pilot exit criteria](pilot-exit-criteria.md) are met. The
first production is then **one Linux machine** running Docker Compose, behind Caddy for HTTPS.

## What it covers

| Area | In v1.0.0-rc.1 |
| --- | --- |
| Messages | EDIFACT read, validated against the directories you build on your machine ([registry generator](registry-generator.md)) and partner rules ([overrides](partner-overrides.md)), and written back; errors explained in plain words ([validation errors](validation-errors.md)) |
| Flows | Declarative mappings with fixtures as tests, run in a sandbox ([mapping reference](mapping-reference.md)); ERP files in CSV, fixed width, JSON and XML; reference flows to start from ([examples](../examples/README.md)) |
| Processing | Received, archived first, recorded once (duplicates detected), parsed, validated, mapped, delivered; CONTRL written for the interchanges that ask for one, and partners' CONTRL matched with what was sent; failed messages explained, and replayed as new linked messages ([architecture](architecture.md)) |
| Transports | SFTP for partners through the SFTP gateway (SFTPGo; FTPS is off and not published by Compose); remote SFTP and FTP servers, polled and pushed to; drop folders of the ERP; email in (IMAP, with a DKIM or DMARC pass of the receiving server) and out (SMTP); signed webhooks out ([connectors](connectors.md)) |
| Configuration | Partners, endpoints, mappings and flows in a test environment, promoted to production once their fixtures pass; the console and the API ([console](console.md)) |
| Security | API tokens with roles and environments; an audit log of every write; endpoint secrets sealed to a public key, which the api cannot open; rate limits and HTTPS at the proxy; the [threat model](threat-model.md) |
| Operations | An install from the published, signed images ([install](install.md)); encrypted and signed backups with a restore drill ([backup](backup.md)); health, metrics, alerts and dashboards ([observability](observability.md), [health dashboards](health-dashboards.md)); alerts by email or signed webhook; capped logs; retention swept every hour, a dry run until you turn it on ([retention](operations.md#retention)); upgrades and migrations by a written policy ([upgrades](upgrades.md)); a daily routine ([operations](operations.md)) |
| AI assistants | A local MCP server on your machine, and a remote one on the instance: read tools, and tools that act in a test environment only, from a partner's specification to a flow that a person promotes ([local](mcp-local.md), [remote](mcp-remote.md)) |

How much one machine carries, and what limits it, is measured in [performance](performance.md).

## What it does not cover

- **AS2** waits for milestone 8: OpenAS2 is the chosen gateway ([ADR 13](adr/0013-as2-gateway.md)).
  Until then, partners exchange files over SFTP, FTP or email.
- **French e-invoicing** waits for milestone 9. A library (`@libredi/einvoice`) writes EN 16931
  invoices (UBL and CII), but no service or command uses it yet, and Libredi is **not a *plateforme
  agréée*** and never acts as one: invoices reach the tax administration through the customer's own
  platform.
- **Several machines**, Kubernetes and Helm, a managed PostgreSQL or an S3 archive, and a hosted
  offer wait for milestone 10. v1.0 runs on one machine; replicas of a service on it are
  supported.
- **Receiving webhooks**: Libredi sends them, partners cannot post files to it yet.
- **Other syntaxes** (X12, AS4 and Peppol) and more messages (PRICAT, INVRPT, SLSRPT, REMADV...)
  come later ([roadmap](roadmap.md)).

## Before relying on it

1. Install it on the machine of the pilot ([install](install.md)), with HTTPS and a first admin
   token, and take a backup that you restore once ([backup](backup.md)).
2. Configure the partners of the pilot in the test environment, from the
   [reference flows](../examples/README.md), with their real files anonymized as fixtures
   ([partner onboarding](partner-onboarding.md)).
3. Run the pilot next to your provider with the [shadow pilot](pilot.md) kit, in
   [shadow mode](pilot.md#shadow-mode), which v1.0.0-rc.1 does not have: take the release after
   it. Compare with `libredi compare`, and decide with the
   [pilot exit criteria](pilot-exit-criteria.md).
4. Read the daily routine and the alerts of [operations](operations.md) before the first day in
   production.

The release candidate is free software under the AGPL-3.0, without a support contract: help is
public and best effort ([SUPPORT.md](../SUPPORT.md)).
