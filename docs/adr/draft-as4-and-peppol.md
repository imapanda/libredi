# Draft: AS4 and Peppol

- Status: **proposed**, a draft for the founder. It gets its number when it is accepted
- Date: 2027-01-02
- Decided by: nobody yet

> Libredi has no AS4 transport, is not a Peppol Service Provider or access point, and gives no
access > to the Peppol Network. Nothing below changes that by itself.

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
  - **Holodeck B2B** (GPL-3.0): a ready gateway, driven through folders like OpenAS2. Its last
    release (8.1.1, April 2026) bundles older libraries: our scan found 27 public advisories, 4 of
    them critical, in the 70 libraries we could identify out of 74, the cryptography library among
    them. That does not show that the gateway can be attacked through them, but Libredi's image
    would have to replace them, and prove that the gateway still works;
  - **a small service of ours around the phase4 library** (Apache-2.0, Java): a very active library.
    The same scan found nothing in phoss AP, an access point built on it (210 libraries identified
    out of 269).

  Both mean Java of our own, in modules around the one or in a service around the other, when
  Libredi has none today and [ADR 4](0004-language-per-service.md) keeps its own code to one
  language. ADR 4 would have to say so first.
- For an operator that **is or becomes a Peppol Service Provider**: phoss AP (Apache-2.0) or
  Oxalis-NG, run by that operator next to Libredi, under its own name. phoss AP does not start
  without a certificate of the Peppol PKI.

**Only Holodeck B2B was run**, on 2027-01-02: two stations of it and an independent one in Python
(the bench `infra/as4-eval`, [#735](https://github.com/imapanda/libredi/pull/735)), on a loaded
machine, with a heap of 1,024 MB and the parts of a message kept on the disk, which is not its
default. It exchanged signed and encrypted messages both ways, with itself and with the independent
station; refused six kinds of bad message with nothing delivered; recovered from a lost receipt and
from a stopped receiver; and delivered 200 orders exactly once. Three weak points:

- **large messages**: 50 MiB cost the receiver 94 seconds of processor time, when 10 MiB cost it 6.
  Peppol asks its providers for up to 100 MB;
- **a transfer that a stop of the sender cuts off** is not sent again after the restart, and no error
  says so. After a kill, OpenAS2 does not send it again either, but reports it when it starts (ADR
  13);
- **one message at a time** as it ships: a message for another partner waited 107 seconds behind a
  large one. A setting changes that.

**phase4 was not run.** What follows about it comes from [its
documentation](https://github.com/phax/phase4/wiki/Security-Hardening), read on 2027-01-02, which
describes its version 5.0. Today's stable version is 4.9.3.

#### Reused means wrapped

The gate of AS2 taught one thing ([#167](https://github.com/imapanda/libredi/issues/167), in
[#726](https://github.com/imapanda/libredi/pull/726), not merged yet). A gateway can speak the
protocol well and still have defaults made for a station that an administrator watches. Libredi has
nobody watching: it decides alone that an invoice was delivered. What it puts around OpenAS2 came to
1,350 lines of Java and two small patches, more work than the 8 days of ADR 13 foresaw.

Any AS4 implementation will need the same. So **Libredi checks the rules below itself, whatever the
gateway does, and a test fails when one stops holding**. A candidate is tested against all of them
before it is chosen.

| Rule | With Holodeck B2B 8.1.1 | What phase4's documentation says (not run) |
| --- | --- | --- |
| 1. A message is taken only if it is signed and encrypted as agreed | unsigned: refused. In clear: taken, so a check to add | a setting, on by default from 5.0 |
| 2. The signer is the partner the message names | not checked, so a check to add | trust goes to authorities; the partner would be for our service to check |
| 3. A delivery counts only on a receipt that is signed, by that partner, for the content sent | a check of ours, as for AS2 | the digests: a setting, on by default from 5.0, for the receipts that hold them. The rest would be for our service |
| 4. No name chosen by a sender becomes a path | held in the bench | our service would name the files |
| 5. What is announced, sent or expanded has a limit before it takes memory or disk | limits of ours, in the proxy and around the gateway, as for AS2 | settings for the message, its parts and the ratio of expansion |
| 6. What is acknowledged is delivered, once | held, but for an identifier that another partner has used: acknowledged, not delivered | a duplicate gets an error by default; identifiers are remembered for 10 minutes by default |

About rule 6: the standard has a receiver detect duplicates on the `MessageId` (AS4 §3.2), whoever
sent the first message. Libredi has to notice that the content is not the same, and say so.

Cost *(estimates, with what the AS2 gate has taught)*:

- **about 20 days with Holodeck B2B**: the 8 days of ADR 13, the P-Modes, newer libraries in its
  image, and rules 1, 2, 3, 5 and 6 in modules of ours, in Java, as around OpenAS2;
- **about 20 days with a service around phase4**: a server, folders, retries and the memory of
  duplicates to write in Java, with fewer rules to add.

Running cost: a second JVM next to the AS2 gateway's. Risks: one lead developer on each of the
candidate projects; a transport to maintain with no user.

### B. Build the subset ourselves

Push, signature, encryption, receipts, resends and duplicates, in TypeScript or Go.

Cost: **40 days or more** *(estimate: ADR 13 put our own AS2 gateway at 25 days, and XML signature
and encryption over attachments is harder than S/MIME)*, then every partner's variant, a security
review of the cryptography, and the move to the new algorithms of eDelivery 2.0.

Risks: XML signature is a well-known source of security holes; we found no mature AS4 library in
TypeScript or Go to lean on. Nothing in our needs calls for it.

### C. Stay out of the protocol; connect to a provider's API

Outside the invoices that the French reform covers, a customer that must reach Peppol signs with a
certified Service Provider. Libredi hands it the documents over its API and collects what arrives,
as it will with a *plateforme agréée* ([#170](https://github.com/imapanda/libredi/issues/170)).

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
| Effort | 2 | 0 | 4 | 5 |
| Security carried by Libredi | 2 | 1 | 4 | 5 |
| Upkeep | 2 | 1 | 3 | 5 |
| Shown to work today | 3: Holodeck B2B does, with the limits above; phase4 was not run | 0 | 1: providers exist, none tried | — |

The two needs do not compete: **A answers "a partner wants AS4", C answers "a customer must reach
Peppol"**.

## Recommendation

1. **Neither now.** No AS4 or Peppol work before v1.0, nor before a partner or a customer asks. AS2
   comes first (ADR 13, milestone 8): our research calls it the most popular EDI channel worldwide,
   and what it builds (outbox folders, results, supervision, purge) is what option A would reuse.
2. **When a customer must reach Peppol: option C**, with the provider that customer chooses.
3. **When a partner asks for plain AS4: option A, wrapped.** Which of the two candidates is decided
   that day, on the bench and a scan of the versions of that day. Today nothing settles it: Holodeck
   B2B was run and has the limits above; phase4 looks better on paper (current libraries, and
   several of the rules are its settings) but nobody here has run it. **So the first step is to run
   phase4 on the bench, in its 5.0**, before any choice.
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
  (eDelivery 2.0, a new message status that providers must receive by 28 February 2027 and send by
  31 March 2027, the SP2SP domain).

### What would change this recommendation

- a retailer or a carrier that only offers AS4;
- a customer ready to be the first user of option C;
- the hosted offer deciding to become a Service Provider itself.

## Consequences, if accepted

- ADR 3's "phase4 for AS4 later" becomes "an existing AS4 implementation, Holodeck B2B or phase4,
  when a partner asks".
- The roadmap's "Later: AS4 (Peppol)" becomes two lines, one for each need.
- ADR 4 says where Java of our own is allowed, before any work on option A.
- The documentation says "Libredi does not speak AS4" and never suggests access to Peppol.
- The French facts are read again once `impots.gouv.fr` is open.

## Questions for the founder

1. Do you know a partner or a prospect that uses AS4 or Peppol today?
2. Do you agree that the project itself stays out of the Peppol membership?
3. May the epic be split and its "done when" rewritten as above?
