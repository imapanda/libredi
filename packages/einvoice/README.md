# @libredi/einvoice

A **format writer**: it turns a [canonical invoice](../../contracts/canonical/README.md) into an
electronic invoice in the two syntaxes of **EN 16931**, the European standard for the semantic model
of an electronic invoice ([#171](https://github.com/imapanda/libredi/issues/171)): UBL 2.1 and
UN/CEFACT CII (D16B). It checks a part of the business rules of the standard, listed below, before
it writes.

An inbound flow writes them when its format is an
[e-invoice format](../../contracts/erp-formats/README.md#e-invoice): the worker and
`libredi convert` turn an EDIFACT INVOIC into the XML file, complete it with the data you give in
the format, and refuse it, with every problem the checks find, when a datum they ask for is still
missing ([#173](https://github.com/imapanda/libredi/issues/173)). The reference flow is
[`invoic-to-einvoice`](../../examples/flows/invoic-to-einvoice).

```ts
import { loadEInvoiceFormat, toCii, toUbl, writeEInvoices } from "@libredi/einvoice";

const format = loadEInvoiceFormat(parse(yaml)); // throws an EInvoiceFormatError that says where
// Completed, checked and written, one invoice at a time: take each file before the next is made.
for await (const { name, bytes } of writeEInvoices(format, () => invoices, invoices.length)) { ... }

const ubl = toUbl(invoice); // the writer alone: UBL 2.1 Invoice, or CreditNote for a credit note
const cii = toCii(invoice); // UN/CEFACT Cross Industry Invoice D16B
```

Both syntaxes declare the customization `urn:cen.eu:en16931:2017`, EN 16931 without a national
profile.

## What this is not

- **Libredi is not a French *plateforme agréée* (PA, formerly PDP)**, and this package does not make
  it one. It is not registered with, approved by or certified by the French tax administration or
  any other authority.
- **It does not transmit invoices** to the French e-invoicing network (a *plateforme agréée* or the
  *portail public de facturation*) nor to Peppol: it writes XML, and the worker hands the file to the
  endpoint of the flow, as any other file. What happens next is the operator's business.
- It does not make an invoice legally compliant: the content (tax treatment, mandatory mentions,
  amounts) is the issuer's responsibility, and an invoice that passes every check here may still be
  refused by a platform that asks for more.
- **Not done**: Factur-X ([research](../../docs/research/factur-x.md)), the French profiles of
  the formats (AFNOR XP Z12-012, any national CIUS) and the API of the platforms (XP Z12-013).

See [Vision](../../docs/vision.md#non-goals-for-now) and
[Research: standards](../../docs/research/standards.md) for the scope of Libredi.

## Completing an invoice

An INVOIC between companies that know each other often names them by their GLN and no more. The
`data` of the format says the rest, as you know it, and `completeInvoice` fills what the invoice
lacks with it:

| `data` | Fills |
| --- | --- |
| `parties` | Of the supplier, the buyer and the delivery party: the GLN, the name, the address, the identifiers (`siren`, `siret`, `vat`) |
| `operationCategory` | What is invoiced: `goods`, `services` or `mixed` |
| `vatOnDebits` | Whether the seller opted to pay the VAT on its services when it invoices them. Not for an invoice for goods |
| `deliveredToBuyer` | `true`: the goods of an invoice that names no delivery party are delivered to the address of the buyer the message names. Not for an invoice for services |
| `customer` | `buyer` or `invoicee`: whom the invoice is for, when the message names two parties that are not the same. EN 16931 has one customer, and the other is then left out |
| `units` | The code of UN/ECE Recommendation 20, or 21 after an X, to write for a unit that the messages code in another way: `{ CLS: XPK }` |
| `exemptionReasons` | Why no VAT is charged, by category |
| `businessProcess` | The business process type (BT-23) to write, by what is invoiced: a code the recipient's platform gives, which Libredi does not know and never makes up. An invoice for which the format gives none, when it gives one for others, is refused (`MISSING_BUSINESS_PROCESS`) |
| `notes` | Notes written on every invoice, such as the payment conditions |

The rules, so that nothing is guessed:

- **what the invoice says is never replaced**. Where the two disagree on a SIREN, a SIRET or a VAT
  number, the invoice is refused (`PARTY_DATA_CONFLICT`): one of them is wrong;
- **a party is found by its GLN**; else, when it or the record has no GLN, by its SIRET; else, when
  the message gives a company neither, by another number that one record only shares. A SIREN and a
  VAT number are those of every establishment of a company: they never tell where goods are
  delivered;
- **an address is completed only by a record that agrees with the parts the invoice gives**.
  Otherwise it stays as it is, and a problem with it says that the format has another one;
- what comes from elsewhere in the same invoice is another way to write the same thing: the SIREN is
  the first nine digits of a SIRET
  ([service-public.fr, F32135](https://entreprendre.service-public.gouv.fr/vosdroits/F32135)), and a
  delivery party with the GLN of the buyer is at the buyer's address.

`completeInvoice` returns what it added, with its path and where it came from.

## What is checked before writing

Every check below is made on every invoice of the message, and the `EInvoiceError` gives the
problems they find, each with a code that does not change, its path in the canonical invoice and
what asks for it: the first 50, and the count of all. Two checks stop earlier: a document that is
not a canonical invoice gives its first problem only, and the tax subtotals are compared with the
lines once all amounts can be read. The worker fails the message with
`EINVOICE_NOT_WRITTEN` and that list, and sends nothing.

**Of EN 16931**, always (`requirements: en16931`, the default, checks no more). The official
validation artefacts run in the CI, on sample invoices, and never on those of an installation. The
rules below are written again here, and only those: an invoice that passes them may still break
another one.

| Code | When | Rule |
| --- | --- | --- |
| `NOT_AN_INVOICE` | The document is not a canonical invoice: the first place where it breaks the schema; or the message holds none | |
| `INVOICE_TOO_LARGE` | An invoice of more than 10,000 lines, or whose XML could take more than 50 MiB, the largest file that Libredi takes and delivers. The standard gives no number: a choice of this package. Nothing else is then checked | |
| `FORBIDDEN_CHARACTER` | The number of the invoice, of a reference, of a party or of an item has a control character, which XML cannot carry. In a text, it becomes a space | |
| `AMOUNT_PRECISION` | An amount with more than two decimals, or a number that is not one | BR-DEC |
| `TOTALS_MISMATCH` | The net total is not the lines minus the discounts plus the charges; the tax subtotals do not add up to the tax; the gross total is not net plus tax; the amount due is not gross minus prepaid, plus the rounding. A tax subtotal is not the sum of its lines, discounts and charges; its tax is a unit of the currency or more away from the base times the rate, or not zero in a category without tax; a category or a rate has no subtotal, or two | BR-CO-13 to 16, BR-S-08, BR-S-09 and those of the other categories |
| `LINE_AMOUNT_MISMATCH` | The quantity times the price, with the discounts and charges of the line, does not give its amount. The standard says how the amount of a line is made, and no rule of the artefacts checks it: refusing it is a choice of this package, because such a line most often has a price for a hundred that does not say so, or a discount that its price already counts. A price is taken as rounded to the decimals it shows, two at least, and the amount may be a cent away from what such a price gives: the room grows with the quantity, and a cent lost on a line is not found. A price for a quantity of zero is refused too | |
| `ACCOUNTING_CURRENCY` | The VAT is given a second time, in the same currency as the invoice: the official rules then find two taxes to add to the net total | BR-CO-15 |
| `MISSING_NAME`, `MISSING_COUNTRY` | The seller or the buyer has no name, or one made of spaces, or no country; or a delivery address has no country | BR-06, 07, 09, 11, 57 |
| `MISSING_SELLER_ID` | The seller has no GLN, SIREN, SIRET or VAT number | BR-CO-26 |
| `MISSING_VAT_ID` | The seller has no VAT number on an invoice that is subject to VAT; the buyer has none for an intra-Community supply, nor any company number for a reverse charge | BR-S-02, BR-IC-02, BR-AE-02 and those of the other categories |
| `INVALID_VAT_ID` | A VAT number does not start with the two letters of a country. Greece may have `EL`, as the rule says, though the artefacts 1.3.17 refuse it | BR-CO-09 |
| `INVALID_COUNTRY`, `INVALID_CURRENCY`, `INVALID_UNIT` | A country, a currency or a unit has a code that is not one: `UK` is `GB`. The countries and currencies are those Node.js knows. For the units, this package knows some eighty common ones, and refuses another until the format says what to write for it (`units`) | BR-CL-04, 05, 14, 23 |
| `MISSING_ITEM_NAME` | An item has neither a description nor a number, or they are made of spaces | BR-25 |
| `VAT_ID_NOT_ALLOWED`, `TAX_CATEGORIES_MIXED` | An invoice not subject to VAT gives a VAT number, or has another category too | BR-O-02, BR-O-11 |
| `CUSTOMER_AMBIGUOUS` | The message names a buyer and an invoicee that are not the same, and the format does not say which is the customer | |
| `CORRECTED_INVOICES_NOT_WRITABLE` | In CII only: a credit note corrects several invoices, and the schema of D16B has a place for one. UBL has them all | |
| `MISSING_TAX`, `MISSING_TAX_RATE` | A discount or charge on the whole invoice has no tax category; a standard rate is zero or absent | BR-32, 37, 48, BR-S-05 to 07 |
| `TAX_RATE_NOT_ALLOWED`, `EXEMPTION_REASON_NOT_ALLOWED` | A rate above zero on a category that has none; the reason of an exemption on a category that is not one: both would be left out of the file | BR-Z-05, BR-S-10 and those of the other categories |
| `MISSING_EXEMPTION_REASON` | An `exempt` subtotal has no `exemptionReason` (the article of law) | BR-E-10 |
| `MISSING_DELIVERY_DATE` | An intra-Community supply has no delivery date | BR-IC-11 |
| `MISSING_PAYMENT_TERMS` | An amount is due on an invoice (not on a credit note), and there is neither a due date nor payment terms. The artefacts 1.3.17 do not check this rule | BR-CO-25 |

**`requirements: france`** adds data that the French tax code (*code général des impôts*, CGI) lists
for an invoice. It is meant for the invoice of a company established in France to another company:
neither fact is verified, and the dates from which the law asks for each datum (1 September 2026 or
2027, by the size of the company) are not applied, but for the date of a corrected invoice.

| Code | Datum | Source |
| --- | --- | --- |
| `MISSING_SIREN`, `INVALID_SIREN`, `INVALID_SIRET` | The SIREN of the seller and of the customer, nine digits, and a SIRET of fourteen when there is one. Asked of a buyer whose country is `FR` only: a choice of this package, the article makes no such limit. Neither the checksum nor the existence of the company is verified | Annexe II, art. 242 nonies A, I-1° |
| `MISSING_ADDRESS` | The address of both. The article asks for an address and no more: a street, a postal code and a city are a choice of this package. A place without a street name gives its locality as `street` | I-1° |
| `MISSING_DELIVERY_ADDRESS` | The delivery address, unless the invoice is for services. The article asks for it when it is not the customer's: an invoice that gives none does not say whether that is so, and `deliveredToBuyer` does | I-7° bis |
| `MISSING_ITEM_NAME` | The description of each line: an item number does not say what is sold | I-8° |
| `MISSING_OPERATION_CATEGORY` | Goods, services or both | I-8° bis |
| `MISSING_VAT_ON_DEBITS` | For services, whether the seller opted for the VAT on debits: `true` or `false`. The article asks for a mention when it did | I-11° bis |
| `MISSING_EXEMPTION_REASON` | Why an intra-Community supply, an export or an operation outside VAT has none. The article asks, for an exemption, for the provision or any other mention that says it, and lets invoices of 150 EUR or less go without: this package asks for a reason each time | I-12°, II |
| `MISSING_CORRECTED_INVOICE` | The invoice a credit note corrects, and its date for a credit note issued from 1 September 2027. The article says *facture rectificative*: taking a credit note for one is a choice of this package | Annexe IV, art. 41 septies D, I and II |

It then writes, in French: what is invoiced and, when the seller took it, the option for the VAT on
debits, as notes (BT-22); and the mention of a reverse charge (13°), in the field of the exemption
reason (BT-120), where EN 16931 has a place for it, or as a note when the message gives a reason of
its own there.

**Not looked at**, because neither the message nor the format can say it, or because the text that
says how was not read: a date of operation that is absent (the article asks for one only when it
differs from the date of issue), the mentions of a VAT group (*assujetti unique*), of a tax
representative, of self-billing and of the margin schemes, deposits, the eco-contribution, early
payment discounts, the legal form and share capital of the seller, a seller without a VAT number
(*franchise en base*), the VAT in euros of an invoice in another currency (the BOFiP,
[BOI-TVA-DECLA-30-20-20-10][bofip], § 380, wants the tax *determined* in euros and does not say that
the invoice shows it: it is written when the message gives it, and not asked for), and **how a
platform expects the category of operation to be coded**: article 41 septies D names `LB`, `PS` and
`LBPS`, and article 41 septies C refers the formats to AFNOR XP Z12-012, which was not read.
`businessProcess` is there to write what your platform asks for.

Sources, read on 1 January 2027: in the [LEGI open
data](https://echanges.dila.gouv.fr/OPENDATA/LEGI/) of the DILA, the CGI, annexe II, article 242
nonies A (version in force since 1 January 2025, `LEGIARTI000050811276`) and annexe IV, articles 41
septies C, D and F (versions in force since 29 July 2026, `LEGIARTI000054606107`,
`LEGIARTI000054606114`, `LEGIARTI000054606154`); on service-public.fr, the pages
[F31808](https://entreprendre.service-public.gouv.fr/vosdroits/F31808) on what an invoice must say
and [F32135](https://entreprendre.service-public.gouv.fr/vosdroits/F32135) on company numbers; the
page of the BOFiP above, version of 18 October 2013. The external specifications of the DGFiP, AFNOR
XP Z12-012 and XP Z12-013 were not read.

[bofip]: https://bofip.impots.gouv.fr/bofip/140-PGP.html/identifiant=BOI-TVA-DECLA-30-20-20-10-20131018

## From the canonical invoice to EN 16931

| Canonical | EN 16931 |
| --- | --- |
| `invoiceKind` | Type 380 (invoice) or 381 (credit note) |
| `issueDate`, `deliveryDate`, `payment.dueDate` | BT-2, BT-72, BT-9 (the date part only) |
| `parties.supplier`, `buyer` | Seller and buyer: GLN as identifier (ICD 0088), `vat` as VAT identifier (BT-31, BT-48), `siren`, or else `siret`, as legal registration (ICD 0002, 0009). With both, the SIRET is an identifier too: next to the GLN for the seller, and for a buyer without a GLN (EN 16931 gives the buyer one). Numbers are written without spaces, dots and dashes. Identifiers of other schemes, such as `duns`, are not written |
| `parties.shipTo` | Deliver to: location (GLN, or else SIRET), name and address |
| `operationCategory`, `vatOnDebits` | Notes (BT-22), with `requirements: france` |
| `references` | The first `order` BT-13, `despatchAdvice` BT-16 and `contract` BT-12, which EN 16931 has one of; every `invoice` BT-25 (those a credit note corrects); the others as supporting documents (BG-24), with their label or what they are |
| `accountingTax` | The currency the VAT is accounted for (BT-6) and the total VAT in it (BT-111), as the message gives it: nothing is converted |
| `totals.roundingAmount` | Rounding amount (BT-114) |
| `payment.iban`, `terms` | Payment means 58 (SEPA credit transfer) with the IBAN, payment terms |
| `adjustments`, `lines[].adjustments` | Document and line discounts (BG-20, BG-27) and charges (BG-21, BG-28); a missing reason becomes "Discount" or "Charge" |
| `tax.category` | VAT category: `standard` S, `zero` Z, `exempt` E, `reverseCharge` AE, `intraCommunity` K, `export` G, `notSubject` O. AE, K, G and O get a standard exemption reason when none is given |
| `product` | Item name (the description, or else an item number), seller's, buyer's and standard (GTIN, ICD 0160) identifiers |
| `quantity.unit` | UN/ECE Recommendation 20: EDIFACT's `PCE` becomes `H87`, packages become their Recommendation 21 code after an X (`PK` to `XPK`, `CS` to `XCS`); no unit is `C62` |

All amounts are written with two decimals; prices and quantities as given.

## Tests

- `pnpm --filter @libredi/einvoice test`: the fixtures (`fixtures/*.json`, fictitious, one per
  case: credit note, discounts and charges with a prepaid amount, intra-Community supply, export in
  CHF, reverse charge, exempt, zero-rated, not subject to VAT) are canonical invoices that add up;
  the facts of each syntax; each error with its rule; and a property that text from a partner
  (any characters, control characters included) is escaped in both syntaxes. `complete.test.ts` has
  the completion, the French requirements, and the cases of `cases/`, each an invoice with its
  format.
- `packages/cli/src/flows.test.ts` and the pipeline tests of the worker run the reference flow
  `invoic-to-einvoice`, from the EDIFACT file to the XML, byte for byte.
- `packages/cli/src/einvoice-cases.test.ts` converts the other INVOIC messages of the flow
  ([`cases/`](../../examples/flows/invoic-to-einvoice/cases): discounts and charges on lines and on
  the invoice, five VAT categories and rates, invoices prepaid in part and in full, a VAT rounded
  line by line, prices for a thousand, texts cut in parts and packages, US dollars with the VAT in
  euros, credit notes, an intra-Community supply, an export, a reverse charge) and one of 2,000
  lines. What each says is written by hand, and read back from the UBL and from the CII, which must
  say the same.
- `scripts/en16931-validate.sh` (and the CI job `EN 16931 invoices`, when this package or the
  canonical contract changes): the official validation, below.

## Check the invoices against the official EN 16931 rules

`scripts/en16931-validate.sh`, from the root of the repository, writes the UBL and the CII of every
fixture, of the contract's example, of every case with its format, and of the INVOIC messages of the
reference flow with one of 2,000 lines (27 invoices, 54 files); then 150 random invoices that the
checks above accept; and checks them:

1. against their **XML Schemas**: UBL 2.1 of OASIS, CII D16B as published with the artefacts, with
   the validator of the JDK (`scripts/XsdCheck.java`);
2. against the **official EN 16931 validation artefacts** 1.3.17 of the European Commission
   ([eInvoicing-EN16931](https://github.com/ConnectingEurope/eInvoicing-EN16931), EUPL-1.2): the
   UBL and CII Schematron, compiled to XSLT, run with Saxon-HE 12.9. A file where no rule fired
   fails, and so does any fatal assertion; the table of rules fired goes to the standard output
   (and to the summary of the CI run).

It first holds the codes this package accepts to the lists of those rules (`scripts/check-codes.ts`):
every country, currency and unit accepted here is in them. The lists are read from the downloaded
artefacts, and are not in the repository.

It also writes the invoices of `src/testing/broken.ts`, which each break one rule and which this
package refuses, and checks that the artefacts refuse each **for the same rule**, in both syntaxes:
the rules cited above are theirs. Those the artefacts cannot judge say why in that file.

What it needs: Docker (the JDK runs in an `eclipse-temurin` image pinned by digest, with
`--network none`), `curl`, `unzip`, `sha256sum` and Node.js 24 or later. It takes about half a
minute once everything is downloaded.

The jars, the zips of the artefacts and the XML Schemas are downloaded on the first run into
`${XDG_CACHE_HOME:-~/.cache}/libredi/en16931`, outside the repository, and checked against the
SHA-256 pinned in the script; the invoices and the reports go to a temporary folder that the script
removes. To start again from nothing, delete the cache folder, and `docker image rm` the JDK image
(about 550 MB) when the disk is short. The 54 files and the random ones are valid against
their schemas, and pass the rules with no error and no warning.

The random invoices (`scripts/write-random.ts`) are there to find what the checks above miss: most of
them are given a mistake, those the checks refuse are left out, and the artefacts must accept the
others.
The seed is fixed, so a run always tries the same ones; for more:

```bash
EN16931_RANDOM=2000 EN16931_SEED=7 scripts/en16931-validate.sh
```

## Licences

- **Nothing of the standard or of its validation material is committed**: no EN 16931 text, no
  schema, no Schematron, no code list. The schemas and the artefacts are downloaded when the check
  runs, and none is redistributed (see [ADR 7](../../docs/adr/0007-standards-licensing.md) for the
  policy and
  [Research: standards](../../docs/research/standards.md#2-licensing-constraints-critical-for-an-agpl-project)
  for the licence of each: the EN 16931 validation artefacts are EUPL-1.2, which lists the AGPL-3.0
  as compatible; UBL 2.1 schemas are not to be modified; the CII schemas are free to copy with
  their notice). Saxon-HE, which runs the rules, is MPL-2.0.
- The code names business terms and rules by their identifiers (BT-2, BG-20, BR-CO-13) and
  explains them in its own words. The few code values it writes (VAT categories, units,
  identifier schemes) are the codes themselves, from the published lists (UNCL 5305, UN/ECE
  Recommendations 20 and 21, ISO 6523).
- The option for the VAT on debits and the mention of a reverse charge are copied from the article
  that words them (242 nonies A, 11° bis and 13°), read in the LEGI open data of the DILA (Licence
  Ouverte). The words for what is invoiced are ours.
- The fixtures are fictitious: made-up names, dates in 2030, and company numbers that are mostly
  zeros and fail their checksums, so that no company can have them.
