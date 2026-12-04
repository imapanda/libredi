# @libredi/einvoice

A **format writer**: it turns a [canonical invoice](../../contracts/canonical/README.md) into an
electronic invoice that follows the syntax and the business rules of **EN 16931**, the European
standard for the semantic model of an electronic invoice, in its two syntaxes
([#171](https://github.com/imapanda/libredi/issues/171)):

```ts
import { toCii, toUbl } from "@libredi/einvoice";

const ubl = toUbl(invoice); // UBL 2.1 Invoice, or CreditNote for a credit note
const cii = toCii(invoice); // UN/CEFACT Cross Industry Invoice D16B, the XML of Factur-X
```

Both declare the customization `urn:cen.eu:en16931:2017`, EN 16931 without a national profile.

## What this is not

- **Libredi is not a French *plateforme agréée* (PA, formerly PDP)**, and this package does not make
  it one. It is not registered with, approved by or certified by the French tax administration or
  any other authority.
- **It does not transmit invoices**: nothing here sends an invoice to the French e-invoicing
  network (a *plateforme agréée* or the *portail public de facturation*), to Peppol or to a buyer.
  It writes XML in memory or to a file, and what happens next is the operator's business.
- It does not make an invoice legally compliant: the content (tax treatment, mandatory mentions,
  amounts) is the issuer's responsibility, and an invoice that follows EN 16931 may still be
  refused by a platform that asks for more.
- **Not done**: Factur-X (the CII inside a PDF/A-3, with its XMP metadata), the French profiles of
  the formats (AFNOR XP Z12-012, any national CIUS) and the API of the platforms (XP Z12-013).

See [Vision](../../docs/vision.md#non-goals-for-now) and
[Research: standards](../../docs/research/standards.md) for the scope of Libredi.

## What is checked before writing

`checkInvoice` (called by both) refuses, with an `EInvoiceError` naming the path in the canonical
invoice and the business rule, what would make an invalid invoice:

| Code | When | Rule |
| --- | --- | --- |
| `AMOUNT_PRECISION` | An amount with more than two decimals | BR-DEC |
| `TOTALS_MISMATCH` | The net total is not the lines minus the discounts plus the charges; the tax subtotals do not add up to the tax; the gross total is not net plus tax; the amount due is not gross minus prepaid | BR-CO-13, 14, 15, 16 |
| `MISSING_COUNTRY` | The seller or the buyer has no country | BR-9, BR-11 |
| `MISSING_TAX` | A discount or charge on the whole invoice has no tax category | BR-32, BR-37 |
| `MISSING_EXEMPTION_REASON` | An `exempt` subtotal has no `exemptionReason` (the article of law) | BR-E-10 |
| `MISSING_PAYMENT_TERMS` | An amount is due, and there is neither a due date nor payment terms | BR-CO-25 |

## From the canonical invoice to EN 16931

| Canonical | EN 16931 |
| --- | --- |
| `invoiceKind` | Type 380 (invoice) or 381 (credit note) |
| `issueDate`, `deliveryDate`, `payment.dueDate` | BT-2, BT-72, BT-9 (the date part only) |
| `parties.supplier`, `buyer` | Seller and buyer: GLN as identifier (ICD 0088), `vat` as VAT identifier (BT-31, BT-48), `siren` or `siret` as legal registration (ICD 0002, 0009) |
| `parties.shipTo` | Deliver to: location (GLN), name and address |
| `references` | `order` BT-13, `despatchAdvice` BT-16, `contract` BT-12, `invoice` BT-25 (the invoice a credit note corrects) |
| `payment.iban`, `terms` | Payment means 58 (SEPA credit transfer) with the IBAN, payment terms |
| `adjustments`, `lines[].adjustments` | Document and line discounts (BG-20, BG-27) and charges (BG-21, BG-28); a missing reason becomes "Discount" or "Charge" |
| `tax.category` | VAT category: `standard` S, `zero` Z, `exempt` E, `reverseCharge` AE, `intraCommunity` K, `export` G, `notSubject` O. AE, K, G and O get a standard exemption reason when none is given |
| `product` | Item name (the description, or else an item number), seller's, buyer's and standard (GTIN, ICD 0160) identifiers |
| `quantity.unit` | UN/ECE Recommendation 20: EDIFACT's `PCE` becomes `H87`, packages become their Recommendation 21 code (`PK` to `XPK`); no unit is `C62` |

All amounts are written with two decimals; prices and quantities as given.

## Tests

- `pnpm --filter @libredi/einvoice test`: the fixtures (`fixtures/*.json`, fictitious, one per
  case: credit note, discounts and charges with a prepaid amount, intra-Community supply, export in
  CHF, reverse charge, exempt, zero-rated, not subject to VAT) are canonical invoices that add up;
  the facts of each syntax; each error with its rule; and a property that text from a partner
  (any characters, control characters included) is escaped in both syntaxes.
- `scripts/en16931-validate.sh` (and the CI job `EN 16931 invoices`, when this package or the
  canonical contract changes): the official validation, below.

## Check the invoices against the official EN 16931 rules

`scripts/en16931-validate.sh`, from the root of the repository, writes the UBL and the CII of every
fixture and of the contract's example (9 invoices, 18 files), and checks them:

1. against their **XML Schemas**: UBL 2.1 of OASIS, CII D16B as published with the artefacts, with
   the validator of the JDK (`scripts/XsdCheck.java`);
2. against the **official EN 16931 validation artefacts** 1.3.17 of the European Commission
   ([eInvoicing-EN16931](https://github.com/ConnectingEurope/eInvoicing-EN16931), EUPL-1.2): the
   UBL and CII Schematron, compiled to XSLT, run with Saxon-HE 12.9. A file where no rule fired
   fails, and so does any fatal assertion; the table of rules fired goes to the standard output
   (and to the summary of the CI run).

What it needs: Docker (the JDK runs in an `eclipse-temurin` image pinned by digest, with
`--network none`), `curl`, `unzip`, `sha256sum` and Node.js 24 or later. On a machine shared with
other heavy jobs, run it under a lock, for example
`flock /path/to/lock scripts/en16931-validate.sh`.

The jars, the zips of the artefacts and the XML Schemas are downloaded on the first run into
`${XDG_CACHE_HOME:-~/.cache}/libredi/en16931`, outside the repository, and checked against the
SHA-256 pinned in the script; the invoices and the reports go to a temporary folder that the script
removes. To start again from nothing, delete the cache folder, and `docker image rm` the JDK image
(about 550 MB) when the disk is short. All 18 files are valid against their schemas, and pass the
rules with no error and no warning (54 to 149 rules fire per file).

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
- The fixtures are fictitious: made-up names, numbers that are mostly zeros, dates in 2030.
