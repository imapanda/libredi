# Canonical documents

Libredi's neutral model of the business documents a trading relationship needs. A partner
mapping turns a message into one of them and an ERP export reads one, so the two sides never
meet directly and a new partner or a new ERP format costs one mapping, not one per pair (see
[architecture](../../docs/architecture.md) and
[ADR 6](../../docs/adr/0006-declarative-mappings-with-jsonata.md)).

| Document | Schema | Example | Carries |
| --- | --- | --- | --- |
| Order | [`order.schema.json`](v1/order.schema.json) | [`order.json`](v1/examples/order.json) | Parties, requested delivery date, references, lines with product, quantity and price |
| Order response | [`order-response.schema.json`](v1/order-response.schema.json) | [`order-response.json`](v1/examples/order-response.json) | Accepted, changed or rejected as a whole and per line, with ordered and confirmed quantities and the confirmed price |
| Despatch advice | [`despatch-advice.schema.json`](v1/despatch-advice.schema.json) | [`despatch-advice.json`](v1/examples/despatch-advice.json) | Despatched lines and, optionally, the nested logistic units with their SSCC, contents and batch numbers |
| Receiving advice | [`receiving-advice.schema.json`](v1/receiving-advice.schema.json) | [`receiving-advice.json`](v1/examples/receiving-advice.json) | What was received and accepted per line, and the reason of each difference with what was announced |
| Order change | [`order-change.schema.json`](v1/order-change.schema.json) | [`order-change.json`](v1/examples/order-change.json) | The lines added, changed or cancelled in an order, with their values after the change; or the whole order again, or its cancellation |
| Price catalogue | [`price-catalogue.schema.json`](v1/price-catalogue.schema.json) | [`price-catalogue.json`](v1/examples/price-catalogue.json) | Products with their prices (net, gross, by quantity, promotional, suggested to the consumer), validity, ordering conditions, weights and tax; whole, or what changes |
| Inventory report | [`inventory-report.schema.json`](v1/inventory-report.schema.json) | [`inventory-report.json`](v1/examples/inventory-report.json) | The stock per product and location: on hand, available, reserved, in transit, on order..., with batches and expiry dates |
| Sales report | [`sales-report.schema.json`](v1/sales-report.schema.json) | [`sales-report.json`](v1/examples/sales-report.json) | What was sold and returned over a period, per point of sale and product, with the price and the amount |
| Remittance advice | [`remittance-advice.schema.json`](v1/remittance-advice.schema.json) | [`remittance-advice.json`](v1/examples/remittance-advice.json) | A payment, the invoices and credit notes it settles, and what was deducted from each with the reason |
| Party information | [`party-information.schema.json`](v1/party-information.schema.json) | [`party-information.json`](v1/examples/party-information.json) | Companies and locations by role, with their address, numbers, contacts and validity; whole, or what changes |
| Transport instruction | [`transport-instruction.schema.json`](v1/transport-instruction.schema.json) | [`transport-instruction.json`](v1/examples/transport-instruction.json) | What a carrier is asked to move: where and when to collect and deliver, who pays, the packages with their weight, volume and SSCC |
| Invoice and credit note | [`invoice.schema.json`](v1/invoice.schema.json) | [`invoice.json`](v1/examples/invoice.json) | Lines, discounts and charges, tax per category and rate, totals, payment terms; optionally, what is invoiced (goods, services or both) and whether the supplier opted for the VAT on debits, the total tax in a second currency and the rounding of the amount due |

[`common.schema.json`](v1/common.schema.json) holds what they share: party, address,
reference, product, quantity, price, tax, adjustment and package. All schemas are JSON Schema
2020-12. The examples mirror the [sample corpus](../../samples/edifact/README.md) where it has a
message of the same kind, and a test checks that they carry the same parties, products and
SSCC. Everything in them is fictitious.

## Conventions

- **Closed objects.** An unknown property is an error, so that a misspelled field in a mapping
  fails its fixtures instead of vanishing.
- **Numbers are decimal strings** (`"12"`, `"2.50"`): no digit is lost on the way, whatever
  the language of the reader. Quantities, prices, rates and amounts all use them; compare
  them as numbers (`"5.5"` and `"5.50"` are the same rate). They have at most 32 characters, and
  every decimal given is kept: nothing is rounded. Prices, rates and the amounts of
  discounts and charges cannot be negative. A credit note keeps positive amounts:
  `invoiceKind` says which way they go, as `document.kind` does in a remittance advice.
- **Dates** are `YYYY-MM-DD`. Where a time can matter (`issueDate`, `despatchDate`,
  `estimatedDeliveryDate`, `receivedDate`) a date-time with a UTC offset is also accepted: a
  mapping adds the offset of the partner when its message has none.
- **Identifiers** are GLN (13 digits), GTIN (8, 12, 13 or 14) and SSCC (18). The schemas check
  the shape. Nothing checks the check digit: a wrong one is for the partner to correct, and the
  goods and the invoice are right all the same.
- **Codes** are short upper-case strings (`EUR`, `FR`, `PCE`). The schemas do not list them:
  they are not ours to copy (see the
  [standards licensing decision](../../docs/adr/0007-standards-licensing.md)). Concepts that
  matter to the logic, such as the response status or the tax category, are Libredi's own small
  enumerations, which a mapping fills from the partner's codes with a lookup table.
- **Parties** are named by role (`buyer`, `supplier`, `shipTo`, ...), each with a GLN, a name,
  an address and extra identifiers such as `vat` or `siret`. A report names who reports and who is
  told (`reporter`, `recipient`), since either side of a trade may send one.
- **Function.** An order, an order response, a despatch advice, a receiving advice, a remittance
  advice, an inventory report or a sales report may say it replaces an earlier document of the same
  number or cancels it (`documentFunction`); absent means original. An order change says what it
  does to its order instead (`changeKind`); a price catalogue and party information whether they are
  whole (`catalogueKind`, `listKind`).
- **Resolving `$ref`.** Schemas refer to each other by relative path, and their `$id` is a
  name, not an address to fetch. A validator must load every file of `v1/` from disk (or from
  the release) and never resolve a reference over the network.
- **References** link documents (`order`, `despatchAdvice`, ...); the `api` follows them to
  chain an order, its response, its despatch advice and its invoice.

## Where a document is checked

Every canonical document of every message is checked against its schema **where it is produced**,
before anything reads it (#638):

| The document is produced by | Checked by |
| --- | --- |
| A mapping whose `flow.direction` is `inbound`: a partner's message, or the rows of an ERP file | The process that runs the mapping, of the translator or of a worker without it, before the output is written. The limits of the document hold for its check too |
| The ERP format, in an outbound flow without an ERP mapping | The worker, as it reads the file. `documentType` and `schemaVersion` may be left out of such a file: the mapping that reads the document names them |
| Either of them, in `libredi convert` | The command, in the same place |
| The fixtures of a mapping (`expected` inbound, `input` outbound) | `libredi test`, `libredi recheck` and the promotion of a flow |

They all use one check, [`canonical-check.ts`](../../packages/contracts/src/canonical-check.ts), so
that a document that promotion accepts is one that production accepts. An invalid document fails
its message with the code `CANONICAL_INVALID`, and nothing of the file is sent:

```text
The mapping "ERP customer invoices (CSV) to canonical invoice" failed (document 2 of 2) in
taxSubtotals: it is missing, and a canonical invoice needs it
(contracts/canonical/v1/invoice.schema.json, rule required)
```

The error names the first problem: its place in the document (`lines[2].unitPrice`), the rule of
the schema that is broken (its JSON Schema keyword) and the schema. There is no setting to turn the
check off: an instance that could would send the invoices it exists to stop.

It runs for every message, so it is counted: each document is checked once, in the memory it is
already in, without a copy, and the check stops at the first problem. Nothing is compiled when it
runs: the validators are code, generated with the types (below), which also works in the process of
the mappings, where no code may be made from text.

## Rules between fields

What a schema cannot say, the same check verifies once the document follows its schema
([`canonical-rules.ts`](../../packages/contracts/src/canonical-rules.ts)), with the same error:
the place, and the name of the rule. Amounts are added exactly, never as binary floats.

| Document | Rule | What must hold |
| --- | --- | --- |
| Invoice | `creditNote` | The `grossTotal` of a credit note is not negative: `invoiceKind` says which way it goes |
| Invoice | `netTotal` | The lines, less the discounts, plus the charges, make `totals.netTotal` |
| Invoice | `oneSubtotalPerRate` | `taxSubtotals` has one entry per category and rate (`5.5` and `5.50` are one) |
| Invoice | `taxableAmount` | The lines and the adjustments of a rate make the `taxableAmount` of its entry |
| Invoice | `subtotalOfEachRate` | Every rate of a line or of an adjustment has its entry, unless its amounts make nothing (free goods, a line taken back) |
| Invoice | `taxAmount` | The `taxAmount` of an entry is its base times its rate, give or take its rounding (below). Nothing is due in a category other than `standard`, even when a rate is written for information |
| Invoice | `taxTotal` | The taxes of the entries make `totals.taxTotal` |
| Invoice | `grossTotal` | `netTotal` and `taxTotal` make `grossTotal` |
| Invoice | `payableAmount` | `grossTotal`, less `prepaidAmount`, plus `roundingAmount`, makes `payableAmount` |
| Despatch advice | `lineNumber` | When it has packages, each line has a number of its own |
| Despatch advice | `packedLine` | The packages hold lines that the document has |

- **Rounding of amounts.** Amounts of two decimals are added exactly. A finer one (a line of `12.345`)
  may have been rounded before it was added: half a cent for each, and for the total, always less
  than 1.00 in all.
- **Rounding of taxes.** Half a cent for each amount of the rate and for the total, always less than
  1.00 in all, as the official rules of EN 16931 allow (BR-CO-17): a supplier may round the tax of
  each delivery note of a month, or start from prices with tax. Or exactly the tax of each line,
  rounded to the nearest cent or cut, then added: a thousand lines of 0.33 at 20 % make 70.00 or
  60.00 that way, and 66.00 at once. All three are taken, and 68.00 is not. An invoice of three
  lines is held to two cents.
- **Currencies.** The cent is a cent, unless the currency has another smallest unit and the totals
  use it: the thousandth of a Tunisian dinar whose totals have thousandths, the franc of a CFP franc
  whose totals have no decimals. An ERP that keeps two decimals for its dinars rounds to the cent.
  The Taiwan dollar, the forint, the rupiah and the Colombian peso are as the franc: invoices there
  have no hundredths, though the standard gives them some.
  The currency decides, not the amounts alone: 100.00 euros is as exact as 100.01.
- **A rate that is not given.** When an adjustment has no `tax`, or a `standard` tax no `rate`, the
  base of each rate is not known: `taxableAmount` and `subtotalOfEachRate` are not checked. The
  others are, `taxAmount` with the same rounding: what the lines of a rate leave of its base counts
  as one amount more.
- **One document stops its file.** A file of twenty invoices of which one does not add up fails
  whole, and the error names the first. Ask the partner for a corrected file under a new
  interchange reference: the same one again is a duplicate.
- **What is not checked**: that a line's amount is its quantity times its price (prices are often
  rounded), and that line numbers differ in a document without packages.

## Versioning

A document says which schema it follows: `"documentType": "order", "schemaVersion": 1`. The
schemas of a version live in `contracts/canonical/v<N>/` and their `$id` contains it.

- **Within a version**, only compatible changes: add a document type, an optional property or a
  definition, or relax a constraint.
- **A rule between fields** may be added within a version when a document that breaks it is wrong,
  and not only unusual. The [upgrade notes](../../docs/upgrades.md) then say so, and
  `libredi recheck` finds who would meet it.
- **A new major version** is needed to remove or rename a property, make one required, tighten
  a constraint or add a value to an enumeration. It is published in `v2/` next to `v1/`, which
  stays until no mapping targets it.
- **Closed objects and compatibility.** A validator knows the schema of its own Libredi
  release, so it rejects a property added by a later release: a mapping that uses a new optional
  property needs that release or a newer one. Code that only reads documents ignores the
  properties it does not know.
- **A mapping targets one version** (see the [mapping format](../mapping/README.md)). Moving a
  partner to version 2 means a new mapping version that passes its fixtures; nothing converts
  documents behind its back.

## TypeScript types

The types, and the validators of the check, are generated from the schemas into
[`packages/contracts`](../../packages/contracts/src/generated/canonical-v1.ts). The types are
imported as `@libredi/contracts/canonical/v1` (a version 2 will get its own path, so both can coexist):

```ts
import type { Order } from "@libredi/contracts/canonical/v1";
```

After changing a schema, regenerate and commit the result:

```bash
pnpm --filter @libredi/contracts generate
```

The CI regenerates the types in memory and fails when the committed file differs, so the types
cannot drift from the schemas. Go types come with the generated clients of issue #182.

## Adding a document type

1. Write its schema and an example in `v1/`, from the definitions of `common.schema.json`.
2. Add it to `CANONICAL_DOCUMENTS` in
   [`canonical.ts`](../../packages/contracts/src/canonical.ts), to the `documentType` of the
   [mapping schema](../mapping/mapping.schema.json), and, with the message types it stands for, to
   `MESSAGE_TYPES` in [`retention.ts`](../../services/worker/src/runtime/retention.ts). Tests fail
   until the three agree.
3. Add its variants to `canonical.test.ts`, and regenerate: the types (above), then the validator
   of the console (`pnpm --filter @libredi/web generate`).
4. Add a reference flow each way to [`examples/flows`](../../examples/README.md), and the message
   type to the tests `reference-messages`, `reference-losses` and `reference-scale` of
   `packages/cli/src`, to the [mapping reference](../../docs/mapping-reference.md#message-types) and
   to the names the console shows (`services/web/src/features/message-types`).

## Changing a schema

1. Change the schema, then the example that shows it. Examples contain fictitious data only.
2. Add a test in [`canonical.test.ts`](../../packages/contracts/src/canonical.test.ts) for a new
   rule: one example that must pass and one broken variant that must fail.
3. Regenerate the types (above) and run `pnpm verify`.
4. Respect the versioning rules above; a breaking change needs its own version directory.
