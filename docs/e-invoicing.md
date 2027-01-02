# Electronic invoices

How to turn the INVOIC messages your system already sends into electronic invoices in the two
syntaxes of EN 16931, the European standard: UBL 2.1 and UN/CEFACT CII. Written for the person who
sets up the flow. Rules read on 1 January 2027; this is not legal or tax advice.

> **Libredi is not a French *plateforme agréée*.** It is not registered with, approved by or
> certified by the tax administration, and it does not act as a platform. It prepares invoices and
> checks a part of what they must say. Sending them, and their compliance, stay with you and the
> platform you chose.

## What Libredi does, and what it leaves to you

| Step | Who |
| --- | --- |
| Read the INVOIC, and refuse one that breaks its EDIFACT directory or whose amounts do not agree | Libredi |
| Complete it with what you wrote in the flow: names, addresses, company numbers, what is invoiced | Libredi, from your data only |
| Check it against a part of EN 16931 and, if you ask, for a part of what the French tax code lists | Libredi: [the list](../packages/einvoice/README.md#what-is-checked-before-writing) |
| Write one XML file per invoice and hand it to the endpoint of the flow | Libredi |
| Say what is true: the VAT treatment, the company numbers, the option for the VAT on debits | You |
| Check the file against the rules of your platform, route it, report to the tax administration | Your platform |
| Keep the invoices for as long as the law asks | You: Libredi keeps its files for the [retention](operations.md#retention) you set, which is not a legal archive |

There is **no connector to a platform** yet
([#172](https://github.com/imapanda/libredi/issues/172)): the flow delivers to an endpoint like any
other, such as an SFTP folder. Ask your platform whether it takes files that way. Our notes on the
French reform ([status October
2026](research/standards.md#5-french-b2b-e-invoicing-reform-status-october-2026)) say that an
invoice in its scope no longer goes straight from the seller to the buyer: ask your platform or your
accountant which of yours are, and do not point the flow at your customer's server for those.

## What is not done

- Factur-X, the PDF that holds the XML ([research](research/factur-x.md));
- a French profile (AFNOR XP Z12-012), the API of the platforms (XP Z12-013) and the external
  specifications of the tax administration: **none of them was read**;
- a seller without a VAT number, a VAT group, a tax representative, self-billing, margin schemes,
  deposits, the eco-contribution;
- receiving electronic invoices, reading the statuses a platform gives back, and e-reporting.

## Before you start

Ask your platform:

1. **which syntax and which version** it takes. Libredi writes UBL 2.1 and CII **D16B**, the versions
   the official EN 16931 rules check. Our [notes](research/standards.md#4-other-syntaxes-and-transports)
   name CII D22B for the French formats, whose specification was not read: if your platform takes no
   other, use UBL;
2. whether it takes the plain EN 16931 profile (`urn:cen.eu:en16931:2017`), or asks for a French
   profile: Libredi writes no other;
3. how it wants **what is invoiced** (goods, services or both) to be coded, and in particular the
   business process code (BT-23). Libredi does not know these codes: you give them in
   `businessProcess`;
4. how it takes files, and how it tells you that it refused one. Libredi does not read those answers.

And gather, for your company and each customer: the SIREN, the SIRET when you use one, the VAT
number, the address, and the GLN your messages use.

## Set up the flow

1. Copy the reference flow
   [`examples/flows/invoic-to-einvoice`](../examples/flows/invoic-to-einvoice). Its mapping reads an
   INVOIC D.96A in the EANCOM style: change it where your messages differ
   ([mapping reference](mapping-reference.md)). It refuses what it does not read, and names it by its
   place, such as `SG25 QTY 192`: map it, or list it in the table `leftOut` of the mapping when the
   invoice can do without. That table says what is left out today: contacts, weights, percentages and
   totals that repeat what is read.
2. In `einvoice.yaml`, choose the `syntax`, set `requirements: france` for the invoices of a company
   established in France to other companies, and write your `data`
   ([every key](../packages/einvoice/README.md#completing-an-invoice)). What a message says is never
   replaced by it: when they disagree on a company number, the invoice is refused.
3. Convert a few real invoices on your machine, which sends nothing. From a copy of the repository,
   with a [registry](registry-generator.md) built, and into a folder that exists, since a message
   may hold several invoices:

   ```bash
   mkdir -p out
   pnpm --filter @libredi/cli libredi convert my-invoice.edi --output out \
     --flow my-flow/flow.yaml --registry ~/.local/share/libredi/registry
   ```

4. Give the files to your platform's own test service, if it has one. It knows rules Libredi does
   not check.
5. Import the flow in the **test** environment first, like any other
   ([onboarding a partner](partner-onboarding.md)).

Invoices hold personal and commercial data: keep them on machines of your own, and use fictitious ones
in an issue or a pull request.

## When an invoice is refused

A message whose invoice cannot be written fails with `EINVOICE_NOT_WRITTEN`, and nothing of it is
sent. The error lists the problems, the first 50 when there are more, each with a code and a place in
the canonical invoice. The console shows them on one line, and `libredi convert` like this:

```text
The electronic invoice is not written (2 problems):
MISSING_SIREN at parties.buyer.identifiers: ...
MISSING_DELIVERY_ADDRESS at parties.shipTo.address: ...
```

| What the codes say | What to do |
| --- | --- |
| `MISSING_...` | For a party, what is invoiced, the delivery address, the option for the VAT on debits, the reason of an exemption or the business process: add it to `data`. For the rest, such as a tax rate, a due date or the name of an item, the message does not say it or the mapping does not read it. Then [replay](operations.md#a-failed-message-and-replay) the message |
| `PARTY_DATA_CONFLICT` | The message and your data give two numbers for one company. Find which is right; do not delete one to make the error go away |
| `CUSTOMER_AMBIGUOUS` | The message names a buyer and an invoicee, and an electronic invoice has one customer. Say which in `data`, with `customer` |
| `TOTALS_MISMATCH`, `LINE_AMOUNT_MISMATCH`, `AMOUNT_PRECISION` | The amounts of the message do not agree. Libredi computes none of them: correct them in the system that sends the message, or the mapping when it reads the wrong one (a price for a hundred, a discount the price already counts). The amount of a line is compared with its price to find such gross errors only: the room left for a rounded price is half a cent for each unit |
| `INVALID_...` | A number or a code is not one: correct it in the message. For a unit, `units` in `data` says what to write for the codes your partners use |
| `CORRECTED_INVOICES_NOT_WRITABLE` | CII has a place for one corrected invoice: use UBL for a credit note that corrects several |

An invoice has **10,000 lines** at most, and takes no more than the 50 MiB of the largest file: a
larger one is refused with `INVOICE_TOO_LARGE`. EN 16931 gives no number; this is a limit of Libredi.
An invoice of several thousand lines may instead fail with `TIMEOUT`: reading it takes longer than one
document may. The limit is a [setting of the translator](translator.md#settings).

The [package](../packages/einvoice/README.md#what-is-checked-before-writing) explains every code and
gives its source.

## What was checked, and what was not

On every change to the writers, the CI validates these sample invoices, in both syntaxes, against
the XML Schemas and the **EN 16931 validation artefacts 1.3.17** of the European Commission:

- from EDIFACT: an invoice at two VAT rates; discounts and charges on lines and on the invoice; four
  VAT rates and an exemption; invoices prepaid in part and in full; a VAT rounded line by line;
  prices for a thousand; long texts and packages; US dollars with the VAT in euros; credit notes; an
  intra-Community supply; an export; a reverse charge; an invoice of 2,000 lines;
- 150 random invoices, and invoices broken on purpose, which the artefacts must refuse for the rule
  Libredi gives.

The artefacts **do not run on your invoices**: Libredi checks the rules it lists, and an invoice that
passes them may break another. None of this was tried with a platform.
