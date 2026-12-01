# @libredi/einvoice

Electronic invoices that follow **EN 16931**, the European standard French e-invoicing builds on,
written from a [canonical invoice](../../contracts/canonical/README.md) in its two syntaxes
([#171](https://github.com/imapanda/libredi/issues/171)):

```ts
import { toCii, toUbl } from "@libredi/einvoice";

const ubl = toUbl(invoice); // UBL 2.1 Invoice, or CreditNote for a credit note
const cii = toCii(invoice); // UN/CEFACT Cross Industry Invoice D16B, the XML of Factur-X
```

Both declare the customization `urn:cen.eu:en16931:2017`, EN 16931 without a national profile.
Factur-X (the CII inside a PDF/A-3) and the profiles of the French platforms are not done yet.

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
  canonical contract changes) writes the UBL and the CII of every fixture and of the contract's
  example, and checks them against the **official EN 16931 validation artefacts** 1.3.17 of the
  European Commission ([eInvoicing-EN16931](https://github.com/ConnectingEurope/eInvoicing-EN16931),
  EUPL-1.2): their Schematron compiled to XSLT, run with Saxon-HE 12.9 in a pinned JDK image,
  without network. The artefacts and the jars are downloaded, checked against their SHA-256 and
  cached; none is committed. All 18 invoices pass, with no warning.

The XML schemas (XSD) of UBL and CII are not checked yet; the Schematron checks the business rules,
the code lists and the structure it reads.
