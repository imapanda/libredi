# Research: AS4 and Peppol

> Research snapshot of **2027-01-01**, for the epic
> [#180](https://github.com/imapanda/libredi/issues/180). Every source below was read that day,
> unless a line says otherwise. Facts marked *(unverified)* could not be read on a primary source.
> This is not legal advice.
>
> **Libredi has no AS4 transport today. Libredi is not a Peppol Service Provider, not a certified
> access point and not a *plateforme agréée*, and using it gives no access to the Peppol Network.**

## In short

- **AS4** is an open OASIS standard for sending files between two servers over HTTPS. Signature,
  encryption and receipts are options of the standard; the European profile and Peppol make them
  mandatory. Two partners can use it without joining anything. It plays the role AS2 plays, with
  SOAP and XML security instead of S/MIME.
- **Peppol** is a network with a membership, a contract, its own certificates, a directory and
  service levels. AS4 is its transport, and a small part of what it asks.
- **The barrier to Peppol is the organisation, not the software.** An operator needs the OpenPeppol
  membership, passed certification tests, a signed agreement with a Peppol Authority, a certificate
  from the Peppol PKI, and from **1 October 2027 an ISO/IEC 27001 certificate** or a listed
  equivalent. Even a test certificate goes through a request to OpenPeppol.
- **Good open-source software exists**: phase4 and phoss AP (Apache-2.0), Oxalis-NG (LGPL-3.0 or
  EUPL), Holodeck B2B (GPL-3.0), Domibus (EUPL). The original Oxalis has been **frozen** since
  January 2026 in favour of Oxalis-NG.
- **In France**, domestic regulated invoices may travel over Peppol **only between accredited
  platforms**. A provider that is not one must not exchange them.

## 1. AS4 on the wire

AS4 is a profile of ebMS 3.0: it picks a subset of it and adds compression, receipts and duplicate
detection. Both are OASIS Standards, [ebMS 3.0 Core][ebms3] of 2007-10-01 and the [AS4 Profile
1.0][as4] of 2013-01-23, now also ISO 15000-1 and 15000-2 ([eDelivery 2.0][ed20] §2).

### The message

One HTTP POST carries one SOAP message, usually with its payloads as attachments in a MIME
`multipart/related` body ([ebMS 3.0][ebms3] §5, [AS4][as4] §2 and §3.1):

1. **A SOAP 1.2 envelope.** Its `eb:Messaging` header holds an `eb:UserMessage`: `MessageId` and
   `Timestamp`, the two parties and their roles, the agreement, a `Service` and an `Action` (what
   the exchange is for), a `ConversationId`, free message properties, and the list of payloads.
2. **The payloads**, one MIME part each, any format. AS4 may compress them (GZIP only). It also
   allows one XML payload in the SOAP body; Peppol does not ([Peppol AS4][pas4] §4.10).

A receipt or an error comes back as an `eb:SignalMessage`. The settings two partners share are
called a **P-Mode** (*processing mode*): addresses, party identifiers, service, action, algorithms,
receipts, retries. It is the counterpart of an AS2 partnership.

### Signature and encryption

AS4 uses WS-Security 1.1 with X.509 certificates: an XML signature over the ebMS header, the SOAP
body and every payload, then XML encryption of the payloads. Each is switched on by the P-Mode
([AS4][as4] §2.1.3.6); eDelivery requires both ([eDelivery 1.14][ed114] §3.2.6). The order is fixed:
compress, sign, encrypt ([AS4][as4] §5.1.8, [eDelivery 1.14][ed114] §3.2.6).

AS4 leaves the algorithms open. The European Commission's **eDelivery AS4 profile** fixes them, and
Peppol builds on it:

| Profile | Published | Signature | Encryption | Status |
| --- | --- | --- | --- | --- |
| [eDelivery AS4 1.14][ed114] | 2018-10-31 | RSA with SHA-256 | AES-128-GCM, key wrapped with RSA-OAEP (SHA-256) | obsolete for the Commission, but **the one Peppol references** |
| [eDelivery AS4 1.15][ed115] | 2020-11-11 | as 1.14 | as 1.14 | obsoleted by 1.16 |
| [eDelivery AS4 1.16][ed116] | 2026-01-28 | as 1.14 | as 1.14 | marked obsoleted by 2.0, though published after it |
| [eDelivery AS4 2.0][ed20] | 2024-12-05 | Ed25519 | AES-128-GCM, key agreed with X25519 | current |

**Version 2.0 is not compatible with the 1.x line**: it says so itself, because the algorithms
changed. A gateway chosen now should be able to speak both.

### Receipts

The receiver answers with an `eb:Receipt`. For non-repudiation it contains the digests of the parts
it received, taken from the sender's signature, and it is signed ([AS4][as4] §5.1.8). eDelivery
requires that form and requires it in the HTTP response ([eDelivery 1.14][ed114] §3.3.2); plain AS4
also allows a later callback.

A receipt says that the message was received, was well formed and passed the receiving AS4 server.
It says nothing about delivery to the business application ([AS4][as4] §3.4). Like the AS2 MDN, it
is a transport receipt, independent of a CONTRL or an APERAK.

### Retries and duplicates

| Feature | AS4 1.0 (§3.2) | eDelivery 1.14 |
| --- | --- | --- |
| Noticing that a receipt is missing | required; error `EBMS:0301` recommended | required, with `EBMS:0301` |
| Sending again | optional; **the same `MessageId`** and the same digests | required |
| Detecting duplicates, on `MessageId` | required; dropping them is a choice | required |
| How long, how often, over which window | left to the implementation | left to the implementation, must be configurable |

The duplicate window is therefore a property of the product chosen. Libredi's own deduplication by
SHA-256 at intake stays useful, as [ADR 13](../adr/0013-as2-gateway.md) concluded for AS2.

### Push and pull

- **Push**: the sender posts the message to the receiver, which therefore needs a server the sender
  can reach. It is the only mode the eDelivery common profile requires.
- **Pull**: the receiver sends a signed or authenticated `eb:PullRequest` for a *message partition
  channel* (MPC) and the message comes in the HTTP response. A company with no public address can
  then receive ([AS4][as4] §2.2, the Light Client profile). eDelivery makes it an optional module.

AS2 has no counterpart of pull. It is AS4's real advantage for small partners, but Peppol forbids it
(section 2).

### AS4 next to AS2

| | AS2 (RFC 4130) | AS4 |
| --- | --- | --- |
| Envelope | S/MIME over HTTP | SOAP 1.2 with attachments over HTTP |
| Receipt | signed MDN, synchronous or not | signed `eb:Receipt`, synchronous or not |
| Resend and duplicates | same Message-ID on a retry and duplicate detection recommended (§5.5, §9.3); the details left to products | detecting a missing receipt and duplicates required; resending optional, with its rules |
| Receiving without a server | no | yes, with pull |
| Several files in one message | through an extension, [RFC 6362](https://www.rfc-editor.org/rfc/rfc6362) | yes |
| What the exchange is about | not expressed | `Service`, `Action`, conversation |

## 2. What Peppol adds to AS4

### Four corners

```text
 C1 sender ──► C2 sender's access point ══ AS4 ══► C3 receiver's access point ──► C4 receiver
                        │                                    ▲
                        └── DNS (SML) ──► SMP ───────────────┘ address and certificate of C3
```

Companies (C1, C4) each have a contract with a Service Provider, directly or through an intermediary
([SP Agreement][spa] clause 9.2); the providers (C2, C3) exchange over AS4. **AS4 is specified
between C2 and C3 only** ([Peppol AS4][pas4] §1); we found no Peppol specification that imposes a
transport between C1 and C2 or between C3 and C4. A customer's own software, an EDI gateway for
example, stands on that outer link: it is not an access point, and gives no access to the network by
itself.

### The Peppol AS4 profile

[Version 2.0.3][pas4] (2024-04-22) is the version in force, built on eDelivery 1.14. It narrows AS4:

- **one-way push only**; pull and two-way exchanges must not be used;
- TLS 1.2, or a newer version when both handshakes agree on it, on port 443, with a certificate from
  a public authority ([transport security policy][ptls]: no self-signed certificate, SSL Labs grade
  A at least);
- party identifiers are the names in the Peppol certificates (`POP000000`); the service is the
  Peppol process and the action the Peppol document type;
- an access point that does not serve the recipient must answer `EBMS:0004` with
  `PEPPOL:NOT_SERVICED`;
- AS4 is the only active transport: the AS2 profiles carry a removal date of 2023-09-06 ([code lists
  v9.8][codes], transport profiles).

### Discovery: SML and SMP

The sender's access point knows only the recipient's identifier. To find where to send:

1. it hashes the identifier (SHA-256, Base32) into a host name and asks the DNS for a **U-NAPTR**
   record. This is the **SML**, and each participant is registered with exactly one SMP ([SML
   1.3.0][sml], in force since 2025-11-01);
2. it asks the **SMP** found there, over HTTPS, for the recipient's signed metadata: which document
   types it accepts, at which AS4 address, with which certificate ([SMP 1.4.0][smp], in force since
   2025-11-01);
3. it checks the certificate against the Peppol PKI, encrypts for it and sends.

OpenPeppol took the SML over from the European Commission in 2026: new addresses became mandatory on
2026-05-31 for SMPs and 2026-08-31 for access points ([SML insourcing][smlmove]). Software that
looks Peppol participants up with the older domain names is out of date.

### Identifiers

A participant is `iso6523-actorid-upis::<scheme>:<value>`; the value is case-insensitive, the scheme
names are case-sensitive ([identifier policy 4.4.0][ids]). In the [code lists v9.8][codes] of
2026-11-26, active schemes include `0088` (GLN), `0002` (SIRENE: a SIREN or a SIRET), `0009`
(SIRET), `0225` (the French e-invoicing address) and `0242` (Service Providers themselves). A GLN
that a retailer already uses in EDIFACT can therefore be a Peppol address, if its Service Provider
registers it.

### Certificates

Only certificates issued by OpenPeppol may be used for signing and encrypting between access points
([Peppol AS4][pas4] §4.7). There are separate test and production authorities. The plan of 2025 for
a new PKI ("G3") set 2026-04-01 for revoking all the old certificates ([PKI migration plan][pki]);
we found no page saying how it went. Production certificates last up to two years and each renewal
needs the annual tests ([Internal Regulations][ir] §5.5).

### Envelope and documents

- Every business document travels inside a **Standard Business Document Header** (SBDH): sender,
  receiver, document type, process, and the country of C1, which is mandatory because reporting
  needs it ([envelope 2.0.2][sbdh], 2026-07-02). A document that is not XML goes in an XML wrapper
  (§2.3). Everything is in UTF-8 ([Network Policy][pnp], rule XML-1).
- The usual documents are **UBL**: invoices ([BIS Billing 3.0][bisb]); order, order response, order
  change, despatch advice and catalogue ([BIS 3][bis3]); the logistics set adds an advanced despatch
  advice, a receipt advice and transport documents ([logistics][logi]). They are close to ORDERS,
  ORDRSP, ORDCHG, DESADV, PRICAT and RECADV in purpose, not in format.
- **EDIFACT over Peppol exists as a trial between providers.** The [code lists v9.8][codes] hold
  four active types for EDIFACT (ORDERS, ORDRSP, DESADV, INVOIC) and four for X12, under a group
  called "eB2B". The [meeting notes of autumn 2026][lm24] say that it is "still working under
  Incubation governance" and that "Production use of agreed artefacts is possible, actually
  desired", name the providers that take part, and plan to **remove these types** and replace them.
  The agreement that OpenPeppol and GENA announced on 2026-12-18 builds on that trial: it creates
  the "SP2SP" domain, whose first use case is subcontracting between providers
  ([announcement][sp2sp]). Our reading: it is not a general way to send EDIFACT to a retailer, since
  the retailer's own provider must take part.

### Message Level Status

A receiving provider must tell the sending one, with a separate **MLS** document, when a message was
rejected after its AS4 receipt. The [Network Policy][pnp] sets the rule and the service levels: for
documents under 10 MB, 99.5 % of statuses leave within 20 minutes of the document's own sending. The
[phase-in plan][mlsin] requires every provider to **receive** them by 2027-02-28 and to **send**
them by 2027-03-31.

## 3. What each asks of an operator

### AS4 alone, with partners you know

The standard names no membership, registration or approval. The operator needs software, a public
HTTPS address (or pull), a key pair, and an agreement with each partner on the P-Mode and the
certificates. In our view that is the same work as AS2.

### Peppol: the software

An access point needs, besides the AS4 profile (duplicate detection included): SML and SMP lookup;
the SBDH; certificate checks; the document types and their validation rules; MLS in both directions;
an SMP, its own or a provider's, to register its receivers; a log of each transaction; and two
monthly reports, on end users and on transactions, sent to OpenPeppol over AS4 within 15 days of the
month's end ([reporting guideline 1.0.2][report]).

The minimum service levels for post-award documents ([SLR 1.0.1][slr], 2022-02-15):

| Requirement | Level |
| --- | --- |
| Availability, monthly, maintenance included | 99.5 % |
| Receipt after the last byte of the document | within 2 seconds |
| Document size | up to 100 MB |
| Telling the sender's customer that a document was not delivered | within 10 minutes |
| Transaction log | kept 3 months at least |
| Reporting a security incident | within 4 hours |

One Linux VM, which is how Libredi v1.0 is deployed, is a thin base for 99.5 % a month with upgrades
included: that is about 3 hours and 40 minutes of interruption in a 31-day month.

### Peppol: the organisation

These fall on the legal entity that runs the service. **No software can carry them for it.**

| Obligation | Source |
| --- | --- |
| Be a member of OpenPeppol AISBL, in the Service Provider category, and stay in good standing | [Internal Regulations][ir] §5.4.1 |
| Pass the certification tests on the Peppol Testbed before entering, then **every year** | [Internal Regulations][ir] §5.4.1, §5.5 |
| Sign the Service Provider Agreement (4.0.2) with the Peppol Authority of its country; in France, the DGFiP | [SP Agreement][spa], [Peppol Authorities][pas] |
| Meet that authority's own requirements and local accreditation, where they exist | [Internal Regulations][ir] §5.4.2, [PASR][pasrlist] |
| Hold an **ISO/IEC 27001** certificate covering the whole Peppol service, or an equivalent from OpenPeppol's list, **by 1 October 2027** | [Internal Regulations][ir] §6.6.2.1, [migration plan][irmig] |
| Keep an inventory of its open-source components, watch their CVEs and patch them, unless a support contract covers them | [Internal Regulations][ir] §6.6.2.3 |
| Identify its customers and verify who they are, each year where a register allows it | [Internal Regulations][ir] §3.3 |
| Have a contract with each end user, give support, keep logs, have backup and recovery procedures | [SP Agreement][spa] clauses 9.2 and 9.4 |
| Accept liability towards the Peppol Authority, and it towards the provider: at most €500,000 per event and €1,000,000 a year, except for wilful acts or gross negligence, or where binding law says otherwise | [SP Agreement][spa] clause 19.3 |

**Fees**, in euros, for an organisation of 1 to 50 employees providing an access point only: 1,050
to join, 1,850 a year, and 1,500 a year once certified. With an SMP, for 1 to 10 employees: 1,800,
2,750 and 2,500 ([fees][fees], read 2027-01-01). The ISO/IEC 27001 certification, the audits and the
staff come on top and weigh far more *(our estimate; no public figure was looked for)*.

**A test certificate** follows the same door: the request needs a signed agreement or membership
form and a business registration document ([enrolment][enrol]), and the approval of the Peppol
Authority and of OpenPeppol. The regulations allow one exception, for parties that are not members,
when their testing "is to the interest of OpenPeppol" ([Internal Regulations][ir] §5.4.2). So the
epic's present "done when", *sending and receiving with a Peppol test access point*, cannot be
reached by code alone.

**End users need none of this.** A company that sends or receives through a Service Provider does
not have to join OpenPeppol ([membership][member]).

## 4. Open-source implementations

State read on GitHub, Docker Hub and the projects' pages on 2027-01-01. "Commits" counts the default
branch since 2026-01-01.

| Project | What it is | Licence | Last release | Activity | Main risk |
| --- | --- | --- | --- | --- | --- |
| [phase4][phase4] | Java **library** for AS4: Peppol, eDelivery 1.x and 2.0, others | Apache-2.0 | 4.9.3 (2026-11-27); 5.0.0-rc1 (2026-11-29) | 478 commits, 31 releases | one maintainer wrote 3,766 of the commits, the next 303 |
| [phoss AP][phossap] | **Complete Peppol access point** on phase4: REST API, PostgreSQL or MySQL, SMP lookup, MLS, reporting; hands documents over by HTTP, S3 or SFTP | Apache-2.0 | 0.15.1 (2026-12-16) | started in January 2026; 601 commits, 24 releases | the same maintainer; still 0.x; two listed users |
| [phoss SMP][phosssmp] | SMP server | MPL-2.0 and Apache-2.0, by module | 8.8.1 (2026-12-17) | active | the same maintainer |
| [Oxalis-NG][oxalisng] | Peppol access point, standalone or embedded | LGPL-3.0 or EUPL-1.1 | 1.5.1 (2026-10-04); 1.6.0-RC1 (2026-12-06) | 79 commits | one person wrote 58 of the 79 commits; backed by the NorStella foundation |
| [Oxalis][oxalis], [Oxalis-AS4][oxalisas4] | the former Oxalis | LGPL-3.0 or EUPL-1.1 | 7.2.0 (2025-11-15) | **frozen**: no new features, will not support new Peppol specifications | do not start from it |
| [Holodeck B2B][holodeck] | **Standalone AS4 gateway**, not tied to Peppol; folders or API | GPL-3.0 (interfaces: LGPL-3.0) | 8.1.1 (2026-04-03) | 64 commits on its `next` branch, 1 release | one lead developer, who wrote 1,013 of the commits, the next 314 |
| [Domibus][domibus] | The Commission's **sample** access point; web application on Tomcat, WildFly or WebLogic with MySQL or Oracle | EUPL (the page gives no version) | 5.2.2 (2026-11-12), patch 5.2.2.3 (2026-12-18) | maintained by the Commission | an application server and a second database engine to run; no PostgreSQL among the databases listed |

Notes:

- **Container images** exist for phoss AP and Oxalis-NG, for amd64 and arm64. We found none
  published by the projects for phase4 (a library) or Holodeck B2B.
- **phoss AP cannot run outside Peppol.** It refuses to start with a certificate the Peppol PKI did
  not issue, and always looks the recipient up in an SMP ([its documentation][phosstest]). So it
  cannot be tested before a test certificate is granted, nor serve for plain AS4 with a known
  partner.
- phase4 states "This project is neither sponsored nor endorsed by OpenPeppol AISBL", and OpenPeppol
  says of the software it lists that it "has not been accredited by OpenPeppol" ([links to
  software][soft]). What OpenPeppol certifies is a Service Provider ([Internal Regulations][ir]
  §5.3).
- Outside Java, we found only young projects: [`as4`](https://pypi.org/project/as4/) in Python
  (Apache-2.0, 0.2.0; its page lists pull, duplicate detection and retries as not implemented),
  [`@n42/edelivery`](https://github.com/node42-dev/node42-edelivery) in Node.js (AGPL-3.0 or
  commercial, first published in March 2026, last release 2026-04-25) and
  [`asx`](https://github.com/hupe1980/asx) in Rust (Apache-2.0). **We found no AS4 library we would
  call mature for TypeScript or Go.** They may serve as independent test partners, as
  `tools/as2-partner` does.

### Known vulnerabilities in what they ship

On 2027-01-01 the projects' own repositories listed one advisory, of low severity, in phoss AP
(GHSA-x93r-h5h5-ww6g, fixed in 0.15.1). The libraries they bundle tell more. We unpacked each
project's published bundle, read the Maven name and version inside each library, and asked
[OSV](https://osv.dev) for the findings on that version:

| Bundle | Released | Libraries identified | Findings | Critical | High |
| --- | --- | --- | --- | --- | --- |
| phoss AP 0.15.1 | 2026-12-16 | 210 of 269 | 0 | 0 | 0 |
| Oxalis-NG 1.5.1, server | 2026-10-04 | 92 of 117 | 8 | 1 (Apache CXF) | 4 |
| Holodeck B2B 8.1.1 | 2026-04-03 | 70 of 74 | 27 | 4 (Bouncy Castle 1.78.1, Derby 10.12) | 10 |

Two limits: the libraries not identified were not checked, and a finding in a library does not show
that the product can be attacked through it. But these are the products a gateway would put on the
internet, and for Holodeck B2B they include the cryptography library. OpenPeppol's rules ask a
Service Provider to follow exactly this (section 3).

### Licences next to AGPL-3.0

Libredi is AGPL-3.0. The Free Software Foundation's [licence list][gnu] speaks of compatibility with
the GPL; it says that GPL-3.0 and AGPL-3.0 modules may be combined in one project (section 13 of
both). Our reading of it:

| Licence | Inside Libredi's code | As its own container |
| --- | --- | --- |
| Apache-2.0 (phase4, phoss AP) | yes: compatible with GPL-3.0 | yes |
| LGPL-3.0 (Oxalis-NG, by choosing it) | yes: compatible with GPL-3.0 | yes |
| GPL-3.0 (Holodeck B2B) | as separate modules, each under its own licence | yes, as OpenAS2 and [ADR 13](../adr/0013-as2-gateway.md) |
| EUPL (Domibus; Oxalis-NG's other choice) | avoid: incompatible by itself, only through its relicensing clause | yes |

A separate container is the simplest answer for all of them, and the one [ADR
3](../adr/0003-reuse-before-build.md) takes for SFTPGo and OpenAS2.

The specifications have licences too: the Peppol Network Policy is under Creative Commons
Attribution-NonCommercial-NoDerivatives 4.0, and the eDelivery profiles (1.15 and later) under
EUPL-1.2. Linking to them is fine; copying Peppol's text, schemas or code lists into this repository
needs a check of each file's licence first ([ADR 7](../adr/0007-standards-licensing.md)).

## 5. France: Peppol and the *plateformes agréées*

Sources: OpenPeppol's French pages, and AIFE. **`impots.gouv.fr` was closed** on that day (the DGFiP
suspended its public sites until 2027-01-04), so the external specifications B2B, the list of
platforms and the DGFiP's own Peppol page were **not** re-read. What the project knew of them on
2026-10-17 is in [the standards
research](standards.md#5-french-b2b-e-invoicing-reform-status-october-2026).

- **The DGFiP is the French Peppol Authority** since 2025-07-08 ([country profile][frprofile]), for
  post-award documents and capability lookup ([PASR France][pasrfr]). A provider based in France
  signs its Peppol agreement with it for those domains ([Internal Regulations][ir] §5.4.1).
- The DGFiP's requirements for Peppol, approved on 2026-02-25, say ([PASR France][pasrfr]):
  - *regulated flows* (invoices between French taxpayers within the reform) **must be exchanged on
    Peppol only between accredited *plateformes agréées***; other Service Providers **must not**
    exchange them (§6 rule 7, §7);
  - each platform needs its own Peppol certificate, and registers its customers under scheme `0225`;
  - a provider acting for French companies must support Factur-X, UBL and CII in the French
    profiles, and the CDAR status messages.
- **The two statuses are separate.** A *plateforme agréée* is accredited by the French tax
  administration; a Peppol Service Provider is certified under OpenPeppol's rules. Regulated flows
  over Peppol need both ([PASR France][pasrfr] §7); in our reading, neither gives the other.
- **Peppol is one way for platforms to reach each other, not the only one**: the French architecture
  document lists it among the "required protocols (which includes the use of Peppol AS4)"
  ([architecture 1.2.0][freia] §3.3.2). The other protocols are in the DGFiP's specifications, not
  re-read *(unverified)*.
- **Only regulated flows are reserved to the platforms.** Invoices outside the reform, between
  French entities or across the border, follow "a normal Peppol eDelivery Network usage"
  ([architecture 1.2.0][freia] §4.2), and documents that are not invoices are outside these rules.
  But any provider acting for French companies, accredited or not, still has duties: the French
  formats, the CDAR messages and the status exchanges ([PASR France][pasrfr] §6).
- A provider that is not accredited may serve French customers by **subcontracting** to a
  *plateforme agréée*. OpenPeppol has a [draft page][frod] on doing it over the SP2SP domain;
  several parts of it are marked TODO. Both ends are Peppol Service Providers there too.
- Scale: a published list of 136 platforms, 108 of them registered without reservation (the page
  gives no date for it); 115 connected to the directory on 2025-12-31 ([AIFE][aife]).

For Libredi this confirms the line of [#170](https://github.com/imapanda/libredi/issues/170): the
domestic invoices that the reform covers go through the **customer's own** platform, by that
platform's API. AS4 and Peppol do not change it.

## 6. What this means for Libredi

These are our conclusions, not facts from a source.

1. **"AS4" and "Peppol" are two projects.** AS4 with known partners is a transport like AS2: a
   gateway, certificates, a test bench. Peppol adds an organisation around it.
2. **The project itself should not aim at Peppol certification.** It is a repository, not an
   operator with end users, service levels and an ISO/IEC 27001 certificate. An operator that wants
   to become a Service Provider can run open-source access-point software next to Libredi, under its
   own name.
3. **A company reaches Peppol as an end user through its own contract with a certified Service
   Provider.** Libredi could hand that provider the documents over its API. **No such connector
   exists today**; it would need no certification of Libredi.
4. **The documents matter as much as the transport.** Peppol carries mostly UBL. Libredi writes
   plain EN 16931 invoices in UBL and CII, without the identifiers of Peppol BIS Billing 3.0,
   Factur-X or a French profile; Peppol's order, order response and despatch advice would be new
   mappings. All of that is work to do with either route.
5. **Words to avoid**: "Peppol access point", "Peppol certified", "Peppol compliant" or "connected
   to Peppol" about Libredi. "Hands documents to your Peppol Service Provider" is true once the
   connector exists, and not before.

Point 2 would narrow the epic #180, whose goal is an exchange with a Peppol test access point. That,
and which way to go, is for the founder to decide in an ADR, not here.

## 7. Open questions

1. **Does any partner ask for AS4 or Peppol?** None is recorded in the project. Without one there is
   nothing to test against, and the choice of profile (eDelivery 1.x, 2.0 or a sector's own) stays a
   guess.
2. **Which providers offer a documented API at a price a small supplier can pay?** OpenPeppol lists
   hosted implementations ([links to software][soft]); prices and terms were not compared.
3. **When will Peppol leave eDelivery 1.14** for version 2.0 and its new algorithms? No date was
   found.
4. **What replaces the EDIFACT document types** in the SP2SP domain, and will end users be able to
   use it or only providers?
5. **Would OpenPeppol grant a test certificate** to an open-source project that is not a member,
   under the exception of §5.4.2? Only a request would tell, and only the founder can make one.
6. **The French texts** behind section 5 must be read again once `impots.gouv.fr` is back.
7. **Holodeck B2B or phase4 for plain AS4?** One is a ready gateway that ships older libraries, the
   other a more active library that needs a service around it. Only a test bench can settle it:
   [`infra/as4-eval`](../../infra/as4-eval/README.md) has run the first, not yet the second.

## Sources

All read on 2027-01-01.

- OASIS: [ebMS 3.0 Core][ebms3] (2007-10-01), [AS4 Profile 1.0][as4] (2013-01-23)
- European Commission, eDelivery: AS4 profile [1.14][ed114], [1.15][ed115], [1.16][ed116] and
  [2.0][ed20]; [Domibus][domibus]
- OpenPeppol, technical: [list of specifications in force][edec] (2026-11-26), [AS4 2.0.3][pas4],
  [SML 1.3.0][sml], [SMP 1.4.0][smp], [envelope 2.0.2][sbdh], [identifiers 4.4.0][ids], [transport
  security 1.1.0][ptls], [Network Policy 1.0.0][pnp], [MLS phase-in 1.0.0][mlsin], [reporting
  guideline 1.0.2][report], [code lists v9.8][codes], [BIS Billing 3.0][bisb], [BIS 3][bis3] (the
  page is titled a development release), [logistics][logi]
- OpenPeppol, governance: [Service Provider Agreement 4.0.2][spa] (2025-05-28), [Internal
  Regulations Part II 5.0.0][ir] (approved 2026-10-07) and its [migration plan][irmig], [service
  level requirements 1.0.1][slr], [PKI migration plan][pki], [certificate enrolment][enrol], [SML
  insourcing][smlmove], [membership][member], [fees][fees], [Peppol Authorities][pas], [software
  list][soft]
- OpenPeppol, SP2SP: [announcement of 2026-12-18][sp2sp], [meeting notes of the trial][lm24]
- France: [country profile][frprofile], [authority-specific requirements][pasrlist] and [those of
  France][pasrfr] (approved 2026-02-25), [Enterprise Interoperability Architecture 1.2.0][freia],
  [subcontracting draft][frod], [AIFE][aife]
- Projects: [phase4][phase4], [phoss AP][phossap] and [its test notes][phosstest], [phoss
  SMP][phosssmp], [Oxalis-NG][oxalisng], [Oxalis][oxalis], [Oxalis-AS4][oxalisas4], [Holodeck
  B2B][holodeck]
- Licences, releases, commits, contributors and advisories: the GitHub API; images: Docker Hub;
  packages: PyPI and npm; known vulnerabilities: [OSV](https://osv.dev)
- [GNU licence list][gnu]

[aife]: https://aife.economie.gouv.fr/nos-applications/facturation-electronique-b2b/
[as4]: https://docs.oasis-open.org/ebxml-msg/ebms/v3.0/profiles/AS4-profile/v1.0/os/AS4-profile-v1.0-os.html
[bis3]: https://docs.peppol.eu/poacc/upgrade-3/
[bisb]: https://docs.peppol.eu/poacc/billing/3.0/
[codes]: https://docs.peppol.eu/edelivery/codelists/
[domibus]: https://ec.europa.eu/digital-building-blocks/sites/display/DIGITAL/Domibus
[ebms3]: https://docs.oasis-open.org/ebxml-msg/ebms/v3.0/core/os/ebms_core-3.0-spec-os.html
[ed114]: https://ec.europa.eu/digital-building-blocks/sites/display/DIGITAL/eDelivery+AS4+-+1.14
[ed115]: https://ec.europa.eu/digital-building-blocks/sites/display/DIGITAL/eDelivery+AS4+-+1.15
[ed116]: https://ec.europa.eu/digital-building-blocks/sites/spaces/DIGITAL/pages/943227070/eDelivery+AS4+-+1.16
[ed20]: https://ec.europa.eu/digital-building-blocks/sites/display/DIGITAL/eDelivery+AS4+-+2.0
[edec]: https://docs.peppol.eu/edelivery/
[enrol]: https://openpeppol.atlassian.net/wiki/spaces/OPMA/pages/4439080961/Peppol+PKI+2025+-+Issuing+and+Enrolment+Process
[fees]: https://peppol.org/join/fees/
[freia]: https://openpeppol.atlassian.net/wiki/spaces/FP/overview
[frod]: https://openpeppol.atlassian.net/wiki/spaces/EIP/pages/5073764354/France+connecting+an+OD+to+a+PA
[frprofile]: https://peppol.org/learn-more/country-profiles/france/
[gnu]: https://www.gnu.org/licenses/license-list.html
[holodeck]: https://github.com/holodeck-b2b/Holodeck-B2B
[ids]: https://docs.peppol.eu/edelivery/policies/Peppol-EDN-Policy-for-use-of-identifiers-4.4.0-2025-02-06.pdf
[ir]: https://openpeppol.atlassian.net/wiki/download/attachments/3963191334/IR%20Part%20II%20v5.0.0.pdf?api=v2
[irmig]: https://openpeppol.atlassian.net/wiki/download/attachments/3963191334/Migration%20Plan%20-%20IR%20Part%20II%20v5.0.0.pdf?api=v2
[lm24]: https://openpeppol.atlassian.net/wiki/spaces/EIP/pages/5545164801/SP2SP+Launch+Meeting+LM-24+29.10.2026
[logi]: https://docs.peppol.eu/logistics/
[member]: https://peppol.org/join/membership/
[mlsin]: https://docs.peppol.eu/edelivery/changelog/2026-07/Peppol%20MLS%20Phase-In%201.0.0%202026-07-02.pdf
[oxalis]: https://github.com/OxalisCommunity/oxalis
[oxalisas4]: https://github.com/OxalisCommunity/Oxalis-AS4
[oxalisng]: https://github.com/OxalisCommunity/oxalis-ng
[pas]: https://peppol.org/members/peppol-authorities/
[pas4]: https://docs.peppol.eu/edelivery/as4/specification/
[pasrfr]: https://openpeppol.atlassian.net/wiki/download/attachments/2889318401/France%20-%20Peppol%20Authority%20Specific%20Requirements_2026.02.27.pdf?api=v2
[pasrlist]: https://openpeppol.atlassian.net/wiki/spaces/AF/pages/2889318401/Peppol+Authority+Specific+Requirements
[phase4]: https://github.com/phax/phase4
[phossap]: https://github.com/phax/phoss-ap
[phosssmp]: https://github.com/phax/phoss-smp
[phosstest]: https://github.com/phax/phoss-ap/wiki/Testing-Without-Peppol-Network
[pki]: https://openpeppol.atlassian.net/wiki/spaces/OPMA/pages/3977936899/Peppol+PKI+2025+-+Certificate+Authority+Migration+Plan
[pnp]: https://docs.peppol.eu/edelivery/policies/Peppol%20Network%20Policy%201.0.0%202026-07-02.pdf
[ptls]: https://docs.peppol.eu/edelivery/policies/PEPPOL-EDN-Policy-for-Transport-Security-1.1.0-2020-04-20.pdf
[report]: https://docs.peppol.eu/edelivery/guidelines/reporting/2024-01-15%20Peppol%20Reporting%20-%20SP%20Operational%20Guideline%20v1.0.2.pdf
[sbdh]: https://docs.peppol.eu/edelivery/envelope/Peppol-EDN-Business-Message-Envelope-2.0.2-2026-07-02.pdf
[slr]: https://openpeppol.atlassian.net/wiki/download/attachments/2891481194/Peppol%20SLA%20Requirements%20v1.0.1.pdf?api=v2
[sml]: https://docs.peppol.eu/edelivery/sml/Peppol-EDN-Service-Metadata-Locator-1.3.0-2025-02-06.pdf
[smlmove]: https://openpeppol.atlassian.net/wiki/spaces/PTPUB/pages/5059608580/SML+Insourcing
[smp]: https://docs.peppol.eu/edelivery/smp/Peppol-EDN-Service-Metadata-Publishing-1.4.0-2025-02-06.pdf
[soft]: https://peppol.org/tools-support/links-to-software/
[sp2sp]: https://peppol.org/openpeppol-and-gena-establish-framework-for-sp2sp-cooperation-within-the-peppol-network/
[spa]: https://openpeppol.atlassian.net/wiki/download/attachments/2889089036/PeppolServiceProviderAgreement_v4.0.2%20APPROVED%202025.05.28.pdf?api=v2
