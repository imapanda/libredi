# Draft: AS4 and Peppol

- Status: **proposed**, a draft for the founder. It gets its number when it is accepted
- Date: 2027-01-01
- Decided by: nobody yet

> Libredi has no AS4 transport, is not a Peppol Service Provider or access point, and gives no access
> to the Peppol Network. Nothing below changes that by itself.

## Context

The epic [#180](https://github.com/imapanda/libredi/issues/180) asks for an exchange over AS4,
"likely through phase4", and is done when Libredi sends and receives "with a Peppol test access
point". [ADR 3](0003-reuse-before-build.md) names phase4 "for AS4 later". Nothing else is decided.

The [research page](../research/as4-peppol.md) has the facts and their sources. Four of them shape
this decision:

1. **AS4 and Peppol are two different things.** AS4 is a standard anyone may use with a known
   partner. Peppol is a network whose providers are members of OpenPeppol, pass yearly tests, sign
   an agreement with an authority, use its certificates and, from 1 October 2027, hold an ISO/IEC
   27001 certificate or a listed equivalent.
2. **The epic's "done when" needs an organisation, not code.** A Peppol test certificate is granted
   on request, to a member, or by exception.
3. **A company can use Peppol without being a provider**, through one it has a contract with.
4. **The French domestic invoices that the reform covers are outside this question.** They go
   through the customer's own *plateforme agréée*
   ([#170](https://github.com/imapanda/libredi/issues/170)).

**No partner of the project has asked for AS4 or Peppol** as far as the repository records. AS2,
which [ADR 13](0013-as2-gateway.md) decided, is not integrated yet (milestone 8).

## Options

### A. Reuse an AS4 implementation behind a gateway

What ADR 13 did for AS2: a third-party station in its own container, driven through folders, with
its configuration generated from Libredi's partners and certificates.

- For **plain AS4** with known partners, two candidates:
  - **Holodeck B2B** (GPL-3.0): a ready gateway, driven through folders like OpenAS2. But its last
    release (8.1.1, April 2026) ships libraries with 27 known findings, 4 of them critical, the
    cryptography library among them. Libredi's image would have to replace them, and prove that the
    gateway still works;
  - **a small service of ours around the phase4 library** (Apache-2.0, Java): a very active library,
    whose sister product phoss AP shows no finding in the 210 libraries we could identify. But it is
    a Java service to write and maintain, and Libredi has none ([ADR
    4](0004-language-per-service.md)).
- For an operator that **is or becomes a Peppol Service Provider**: phoss AP (Apache-2.0) or
  Oxalis-NG, run by that operator next to Libredi, under its own name. phoss AP does not start
  without a certificate of the Peppol PKI.

Measured once, on 2027-01-01, with two Holodeck B2B stations and an independent Python station (the
bench `infra/as4-eval`, [#735](https://github.com/imapanda/libredi/pull/735)):

- it exchanged signed and encrypted messages both ways between its own stations and received from
  the independent one; refused six kinds of bad message with nothing delivered; delivered a
  duplicate once; recovered from a lost receipt and from a receiver stopped for a few seconds; and
  delivered 200 orders exactly once;
- **it does not tie a signature to the partner the message names, nor require encryption**, by its
  own documentation. With certificates issued by a common authority, one partner could send in the
  name of another. Libredi would have to add both checks; how was not studied;
- a 50 MiB message failed with a heap of 384 MB, the size that suffices to OpenAS2; a larger heap
  was not tried. Restarts during a transfer, and sending to the independent station, are not known
  yet.

Cost: about **10 days** with Holodeck B2B *(estimate, from the 8 days of ADR 13: a P-Mode carries
more settings than an AS2 partnership, and the image, folders, results and supervision are the same
work again)*, and about **15 to 20** with a service around phase4 *(estimate)*. Running cost: a
second JVM next to the AS2 gateway's.

Risks: one lead developer on each of the candidate projects; a transport to maintain with no user.

### B. Build the subset ourselves

Push, signature, encryption, receipts, resends and duplicates, in TypeScript or Go.

Cost: **40 days or more** *(estimate: ADR 13 put our own AS2 gateway at 25 days, and XML signature
and encryption over attachments is harder than S/MIME)*, then every partner's variant, a security
review of the cryptography, and the move to the new algorithms of eDelivery 2.0.

Risks: XML signature is a well-known source of security holes; we found no mature AS4 library in
TypeScript or Go to lean on. Nothing in our needs calls for it.

### C. Stay out of the protocol; connect to a provider's API

A customer that must reach Peppol signs with a certified Service Provider. Libredi hands it the
documents over its API and collects what arrives, as it will with a *plateforme agréée*
([#170](https://github.com/imapanda/libredi/issues/170)).

Cost: about **5 days** for the first provider, 2 to 3 for each next one *(estimate)*: an endpoint
type in the connectors, credentials in the sealed store, statuses turned into `transport.result`.
The Peppol documents in UBL (order, order response, despatch advice) are mappings to add, needed
with any option.

Risks: each provider has its own API; the customer pays the provider; the terms and prices of
providers were not compared.

### D. Nothing for now

No cost. Risk: a partner asks and waits for the work above.

## Comparison

Scores from 0 to 5, higher is better, with today's knowledge:

| Criterion | A. Reuse | B. Build | C. Provider's API | D. Nothing |
| --- | --- | --- | --- | --- |
| Reaches a partner on plain AS4 | 5 | 4 | 1: only if the provider offers it | 0 |
| Reaches Peppol for a customer, without certification | 0: needs the operator to be a provider | 0 | 5 | 0 |
| Effort | 3 | 0 | 4 | 5 |
| Security carried by Libredi | 3 | 1 | 4 | 5 |
| Upkeep | 3 | 1 | 3 | 5 |
| Shown to work today | 3: exchanges and refusals pass; large files and restarts not known | 0 | 1: providers exist, none tried | — |

The two needs do not compete: **A answers "a partner wants AS4", C answers "a customer must reach
Peppol"**.

## Recommendation

1. **Neither now.** No AS4 or Peppol work before v1.0, nor before a partner or a customer asks. AS2
   comes first (ADR 13, milestone 8): our research calls it the most popular EDI channel worldwide,
   and what it builds (outbox folders, results, supervision, purge) is what option A would reuse.
2. **When a customer must reach Peppol: option C**, with the provider that customer chooses.
3. **When a partner asks for plain AS4: option A.** Which of the two candidates is decided that day,
   on the bench and a scan of the versions of that day. Holodeck B2B is the cheaper one only if it
   has a release with current libraries by then, and if the two missing checks are easy to add.
4. **Never option B.**
5. **The Libredi project does not seek to become a Peppol Service Provider.** The hosted offer
   (milestone 10) is the one place where the question could come back: it would then be a decision
   about a company, its certification and its staff.
6. **The epic #180 is split in two and its "done when" rewritten**: *(a)* a signed and encrypted
   message and its receipt exchanged with a partner's AS4 station, both ways; *(b)* a document
   handed to a customer's Peppol Service Provider through its API, and its status read back.

### Why

- The effort goes where there are users. An unused transport still has to be patched: it would bring
  a JVM, a keystore and a public HTTP endpoint into every review.
- Option C lets a customer use the network through the provider it pays. The membership, the audits
  and the service levels stay with that provider; Libredi only writes a connector.
- Nothing is lost by waiting: the candidates are free software, and the specifications are moving
  (eDelivery 2.0, a new message status mandatory in March 2027, the SP2SP domain).

### What would change this recommendation

- a retailer or a carrier that only offers AS4;
- a customer ready to be the first user of option C;
- the hosted offer deciding to become a Service Provider itself.

## Consequences, if accepted

- ADR 3's "phase4 for AS4 later" becomes "an existing AS4 implementation, Holodeck B2B or phase4,
  when a partner asks".
- The roadmap's "Later: AS4 (Peppol)" becomes two lines, one for each need.
- The documentation says "Libredi does not speak AS4" and never suggests access to Peppol.
- The French facts are read again once `impots.gouv.fr` is open.

## Questions for the founder

1. Do you know a partner or a prospect that uses AS4 or Peppol today?
2. Do you agree that the project itself stays out of the Peppol membership?
3. May the epic be split and its "done when" rewritten as above?
