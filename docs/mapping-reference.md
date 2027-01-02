# Mapping reference

A one-page reference for writing and reviewing a mapping: the keys of the file, what each field
can be, what the input looks like, and a JSONata cheat sheet for EDI. The format itself, with its
rules and their reasons, is [`contracts/mapping`](../contracts/mapping/README.md); its schema is
[`mapping.schema.json`](../contracts/mapping/mapping.schema.json). Where the two pages differ, the
contract wins.

## The file

```yaml
# yaml-language-server: $schema=../mapping.schema.json
formatVersion: 1
name: ORDERS D.96A to canonical order
description: The orders of a fictitious retailer.
version: 1
flow:
  direction: inbound
  message: { syntax: edifact, type: ORDERS, version: D.96A }
  canonical: { documentType: order, schemaVersion: 1 }
lookups:
  units: { PCE: PCE, KGM: KGM }
fields:
  documentType: { expression: '"order"' }
  schemaVersion: { expression: "1" }
  documentNumber: { expression: BGM.e2 }
  lines:
    forEach: SG25
    fields:
      lineNumber: { expression: $number(LIN.e1) }
fixtures:
  - name: one line
    input: { ... }
    expected: { ... }
```

| Key | Required | Content |
| --- | --- | --- |
| `formatVersion` | yes | `1` |
| `name` | yes | What the mapping is for, 1 to 1,000 characters |
| `description` | no | More words for the reviewer |
| `version` | yes | Revision, a whole number from 1; a promoted revision is never edited |
| `flow.direction` | yes | `inbound` (message to canonical) or `outbound` (canonical to message) |
| `flow.message` | yes | `syntax` (`edifact`, `x12`, `csv`, `fixed-width`, `json`, `xml`), `type`, optional `version` |
| `flow.canonical` | yes | `documentType` (`order`, `orderResponse`, `despatchAdvice`, `invoice`, `receivingAdvice`, `orderChange`, `priceCatalogue`, `inventoryReport`, `salesReport`, `remittanceAdvice`, `partyInformation`, `transportInstruction`), `schemaVersion: 1` |
| `lookups` | no | Tables of string keys to string values, by name |
| `fields` | yes | The properties of the output, by name (below) |
| `fixtures` | yes | At least one: `name` (unique), `input`, `expected` |

## Fields

Each property of `fields` is one of three things:

| Kind | Keys | Gives |
| --- | --- | --- |
| Value | `expression` | The result of one JSONata expression |
| Object | `fields` | An object of the properties listed |
| Array | `forEach` and `fields` | One object per item that `forEach` selects; inside, `$` is the item |

Any field may also carry review metadata: `confidence` (`high`, `medium`, `low`; a `low` field
blocks promotion until a person reviews it), `specRef` (`source`, `location`, optional `url`) and
`note`.

What an expression can use:

| Name | Is |
| --- | --- |
| `$` | The input; inside a `forEach`, the current item |
| `$root` | The whole input, also inside a `forEach` (not `$$` or `%`) |
| `$lookups` | The lookup tables: `$lookup($lookups.units, "PCE")` |
| `$index` | Position of the current item in the innermost `forEach`, from 0 |

The rules that matter most when reading a result:

- **Nothing is left out loud.** An expression that gives nothing (a missing input, an unknown
  lookup key, `null`) leaves its property out; an object or an item left empty is left out too.
- **A `forEach` of nothing** leaves the property out, not an empty array. One value is a list of
  one.
- **To fail instead of leaving out**, write `value ?? $error("why")`: the whole document fails,
  nothing partial is kept.
- **Numbers stay text.** Canonical amounts and quantities are decimal strings (`"2.50"`): copy
  them as they are. Use `$number` only where the target is a number, such as `lineNumber`.

## The input and the output

The shape depends on the other side of the flow, and every fixture shows it.

| Syntax | Inbound input, outbound output |
| --- | --- |
| `edifact` | The message as the parser lays it out: segments by tag (`BGM`), groups by id (`SG25`), elements `e1`, `e2`..., components `c1`, `c2`...; plus `interchange` and `message` when reading. See [EDIFACT messages](../contracts/mapping/README.md#edifact-messages) |
| `csv`, `fixed-width` | `{ "rows": [...] }` or the shape the [ERP format](../contracts/erp-formats/README.md) describes: what its columns name |
| canonical | A document of [`contracts/canonical`](../contracts/canonical/README.md) (inbound output, outbound input) |

An ORDERS message, as a mapping reads it (`orders-d96a-s3-unoa-minimal.edi` of the sample
corpus, shortened):

```json
{
  "interchange": { "sender": { "id": "9520000000011", "qualifier": "14" }, "reference": "IC000001" },
  "message": { "reference": "1", "type": "ORDERS", "version": "D", "release": "96A", "agency": "UN" },
  "BGM": { "e1": { "c1": "220" }, "e2": "PO-0001", "e3": "9" },
  "DTM": [{ "e1": { "c1": "137", "c2": "20301015", "c3": "102" } }],
  "SG2": [
    { "NAD": { "e1": "BY", "e2": { "c1": "9520000000011", "c3": "9" } } },
    { "NAD": { "e1": "SU", "e2": { "c1": "9520000000035", "c3": "9" } } }
  ],
  "SG25": [
    { "LIN": { "e1": "1", "e3": { "c1": "9520000010010", "c2": "EN" } },
      "QTY": [{ "e1": { "c1": "21", "c2": "10", "c3": "PCE" } }] }
  ]
}
```

## Message types

What the reference mappings of [`examples/flows`](../examples/README.md) read and write for each
message, to start a mapping of your own from. They follow the message structure of D.96A, with
the segments and the codes that two fictitious partners use, no more: your partner's guide decides
for yours. The group numbers of another directory differ (`SG26` is the line of an ORDCHG in
D.96A, `SG27` in D.01B), so a mapping is written for one directory
([both, for every message](directories.md#the-same-message-in-two-directories)).

**What a mapping does not name, it does not read, and nothing says so.** Before you use one, list
the segments and the qualifiers of your partner's samples with `libredi inspect`, and compare them
with the tables below: a second price, another date or a level of packages that your partner sends
needs a field, or an `$error` that refuses it.

| Message | Canonical document | Reference flows |
| --- | --- | --- |
| ORDERS | `order` | [`orders-to-csv`](../examples/flows/orders-to-csv) |
| ORDRSP | `orderResponse` | [`ordrsp-to-csv`](../examples/flows/ordrsp-to-csv), [`csv-to-ordrsp`](../examples/flows/csv-to-ordrsp) |
| DESADV | `despatchAdvice` | [`desadv-to-csv`](../examples/flows/desadv-to-csv), [`csv-to-desadv`](../examples/flows/csv-to-desadv) |
| INVOIC | `invoice` | [`invoic-to-csv`](../examples/flows/invoic-to-csv), [`csv-to-invoic`](../examples/flows/csv-to-invoic) |
| [RECADV](#recadv-receiving-advice) | `receivingAdvice` | [`recadv-to-csv`](../examples/flows/recadv-to-csv), [`csv-to-recadv`](../examples/flows/csv-to-recadv) |
| [ORDCHG](#ordchg-order-change) | `orderChange` | [`ordchg-to-csv`](../examples/flows/ordchg-to-csv), [`csv-to-ordchg`](../examples/flows/csv-to-ordchg) |
| [PRICAT](#pricat-price-catalogue) | `priceCatalogue` | [`pricat-to-csv`](../examples/flows/pricat-to-csv), [`csv-to-pricat`](../examples/flows/csv-to-pricat) |
| [INVRPT](#invrpt-inventory-report) | `inventoryReport` | [`invrpt-to-csv`](../examples/flows/invrpt-to-csv), [`csv-to-invrpt`](../examples/flows/csv-to-invrpt) |
| [SLSRPT](#slsrpt-sales-report) | `salesReport` | [`slsrpt-to-csv`](../examples/flows/slsrpt-to-csv), [`csv-to-slsrpt`](../examples/flows/csv-to-slsrpt) |
| [REMADV](#remadv-remittance-advice) | `remittanceAdvice` | [`remadv-to-csv`](../examples/flows/remadv-to-csv), [`csv-to-remadv`](../examples/flows/csv-to-remadv) |
| [PARTIN](#partin-party-information) | `partyInformation` | [`partin-to-csv`](../examples/flows/partin-to-csv), [`csv-to-partin`](../examples/flows/csv-to-partin) |
| [IFTMIN](#iftmin-transport-instruction) | `transportInstruction` | [`iftmin-to-csv`](../examples/flows/iftmin-to-csv), [`csv-to-iftmin`](../examples/flows/csv-to-iftmin) |

In the eight types that have a section here, dates are in format 102, and another format is refused
in words.

**What would change a quantity, an amount, a price or its dates is refused when the mapping does not
read it**, in the same eight types: another qualifier, the same one twice, a second currency. What
only adds to the document (a transport mode, a contact, a serial number of no use to the ERP) is not
read, and nothing says so, as above. The number of a party or of a place is a GLN: one that is not
from GS1 (an agency other than 9 in `C082` or `C517`, third component) is refused.

### RECADV, receiving advice

What the receiver counted, against what was announced.

| In the message (D.96A) | In the canonical document |
| --- | --- |
| `BGM.e3` 9, 5, 1; `BGM.e2` | `documentFunction`; `documentNumber` |
| `DTM` 137, 50 | `issueDate`, `receivedDate` |
| `SG1.RFF` `AAK`, `ON` | `references`: the despatch advice, the order |
| `SG4.NAD` `BY`, `SU`, `SF`, `DP` | `parties`: `buyer`, `supplier`, `shipFrom`, `shipTo` |
| `SG16.SG22.LIN`, and its `PIA` `SA` | One of `lines`; the levels (`CPS`) are not kept, and a line on several levels is refused |
| `QTY` 12, 48, 194 | `despatchedQuantity`, `receivedQuantity` (required), `acceptedQuantity` |
| `QVR` | One of `discrepancies`: its quantity, and its reason from the discrepancy code (`AC` `excess`, `AE` `notAnnounced`, `AF` `damaged`, `AG` `late`) or else from the quantity qualifier (119 `missing`, 121 `excess`, 124 `damaged`) |
| `SG26.GIN` `BX`, `BJ` | `batchNumber` (one: several are refused), `sscc`. A line without an SSCC takes those of the packages of its level (`SG17.SG18.SG20.GIN`), else of the level that holds it |

- **No accepted quantity means that all of it is accepted**: the ERP mapping writes the quantity
  received in its place, and refuses a line that is damaged, expired or of another product without
  saying how much of it is accepted.
- **An ERP file has less room than the message.** The ERP mapping refuses what its file cannot say:
  an advice that replaces or cancels an earlier one, a line in several units, a note.
- **A quantity that the table does not name is refused.** QTY 195 and 196 are received and not
  accepted, to be returned or destroyed: left unread, the whole of the line would count as accepted.
- **QVR gives no unit**: its quantity is in the unit of the quantity received. A document that has
  a discrepancy in another unit is refused on the way out.
- **Refused on the way out**: a reason without an agreed code (`expired`, `wrongProduct`, `other`),
  and a note, which RECADV D.96A has no segment for (D.01B has `FTX`).

### ORDCHG, order change

What changes in an order that was already sent, or the whole order again.

| In the message (D.96A) | In the canonical document |
| --- | --- |
| `BGM.e3` 4, 5, 1 | `changeKind`: `change`, `replacement`, `cancellation` of the whole order |
| `BGM.e2`; `DTM` 137, 2 | `documentNumber` (of the change); `issueDate`, `requestedDeliveryDate` |
| `SG1.RFF` `ON`, and its `DTM` 171 | `references`: the order, with its date. Required: a change that names no order is refused |
| `SG3.NAD` `BY`, `SU`, `DP`, `IV` | `parties`: `buyer`, `supplier`, `shipTo`, `invoicee` |
| `SG8.CUX` 2 | `currency` |
| `SG26.LIN.e2` 1, 2, 3, 4 | `action` of the line of a change: `added`, `cancelled`, `changed`, `unchanged` |
| `QTY` 21, 18 | `quantity` after the change, `previousQuantity` before it |
| `SG30.PRI` `AAA`; `DTM` 2 | `unitPrice` and the quantity it is for, `requestedDeliveryDate` of the line |
| `FTX`, of the message or a line | `notes` |

- **The line number is that of the order**, so that the ERP finds what changes; an added line has a
  new one, and always a quantity.
- **What a change does not name does not change**; what a replacement does not name is no longer
  ordered. Ask your partner which of the two it sends.
- **A cancellation cancels the whole order.** One that has lines is refused: partners write it to
  cancel those lines only, which is a change with action 2.
- **Refused on the way in**: a change that changes nothing, as a whole or in a line; a replacement
  without lines; a line number given twice; a quantity the table does not name; a price for another
  unit than that of the quantity (`C509`, sixth component).
- **Refused on the way out**: a note longer than one line of `FTX` (70 characters), rather than
  cut. Refused by the ERP mapping, whose file has no column for it: an invoicee, a reference to
  something else than the order, a price for several units and a line in several units.

### PRICAT, price catalogue

The products of a supplier and their prices, whole or with what changes only.

| In the message (D.96A) | In the canonical document |
| --- | --- |
| `BGM.e3` 9 or 5, 4 | `catalogueKind`: `full`, `changes` |
| `BGM.e2`; `DTM` 137, 157, 36 | `documentNumber`; `issueDate`, `validFrom`, `validTo` |
| `SG2.NAD` `SU`, `BY`; `SG6.CUX` 2 | `parties`; `currency` (required) |
| `SG16.SG33.LIN`, and its `e2` 1, 2, 3, 4 | One of `lines`, and its `action`: `added`, `withdrawn`, `changed`, `unchanged`. The groups (`PGI`) are not kept |
| `PIA` `SA`, `IN`; `IMD` `F` | `product`: the numbers of the supplier and of the buyer, the description |
| `SG37.PRI` `AAA`, `AAB`, `AAA` with `PRP`, `AAE` with `SRP` | One of `prices`: `net`, `gross`, `promotional`, `suggestedRetail`, with the quantity it is for |
| `SG37.RNG` 4; `SG37.DTM` 157, 36 | The quantity from which the price applies; the dates between which it does |
| `QTY` 53, 59; `MEA` `N`, `G`; `ALI.e1` | `ordering`; `netWeight`, `grossWeight`; `countryOfOrigin` |
| `SG35.TAX` `VAT`; `DTM` 157, 36 | `tax`; `validFrom`, `validTo` of the line |

- **A price with a type the table does not name is refused**, a price per traded unit among them:
  taken for the price of a consumer unit, it would be wrong by the size of the box.
- **What changes a price is refused**, since the price of the line alone would be wrong: an
  allowance or a charge (`ALC`), a price, a tax, a date or a currency of a whole group of lines or of
  the catalogue, a currency or a multiplier of one price, a price that ends at a quantity (`RNG`, third
  component), another tax than VAT. So are another `QTY` or `DTM` than those of the table, a line
  without a price unless it is withdrawn or unchanged, and two prices of one type for the same
  quantity and dates.
- **A product leaves a full catalogue by not being in it**, and a catalogue of changes with action
  2. Each line of a catalogue of changes says what changes, or is refused; only there does a line
  have an `action`.
- **The VAT rate is a text** (`5278`) and not a number: it comes as the supplier wrote it, `5,5` or
  `20.`, and the mapping gives it the form of a decimal.
- **Refused on the way out**: the brand of a product, for which D.96A has no code in `IMD`. Refused
  by the ERP mapping, whose file has the VAT rate only: a product that is exempt or under reverse
  charge.

### INVRPT, inventory report

The stock someone holds: a retailer's for its supplier, or the other way round.

| In the message (D.96A) | In the canonical document |
| --- | --- |
| `BGM.e3` 9, 5, 1; `BGM.e2` | `documentFunction`; `documentNumber` |
| `DTM` 137, 366 | `issueDate`, `stockDate` |
| `SG2.NAD` `GY`, `MR`, `SU`, `BY` | `parties`: `reporter`, `recipient`, `supplier`, `buyer` |
| `SG9.LIN`, and its `LOC` 14 | One of `lines`, and its `location`. A product at two locations is two lines |
| `SG11.QTY` 145 or 17, 60, 66, 27 or 89, 124, 198 or 57, 73, 97, 98 | One of `quantities`: `onHand`, `available`, `reserved`, `blocked`, `damaged`, `inTransit`, `onOrder`, `minimum`, `maximum` |
| `SG11.GIN` `BX`; `SG11.DTM` 36 | `batchNumber`, `expiryDate` of the quantity |

- **States overlap**: what is available or reserved is also on hand. Add up one state, never all of
  them.
- **Another state is refused**, and so is a location given with a quantity instead of its product:
  ask your partner which qualifiers it uses, and add them to the lookup table.
- **A movement is not a stock.** A quantity with an `INV` or a `STS` says what came in or went out,
  or what became of it: refused, as is the stock by package (`CPS`).
- **The same state twice would count twice**: refused in one line, unless the batch or the expiry
  date differs. 145 and 17 are the same state here.
- **One batch for a quantity**: a `GIN` with several numbers, a range or another qualifier than `BX`
  is refused, and so is another date than the expiry date, or a date given with the line and not with
  its quantity. So is another party than those of the table, such as a warehouse.

### SLSRPT, sales report

What was sold over a period, by point of sale.

| In the message (D.96A) | In the canonical document |
| --- | --- |
| `BGM.e3` 9, 5, 1; `BGM.e2` | `documentFunction`; `documentNumber` |
| `DTM` 137, 90, 91 | `issueDate`, `periodStart`, `periodEnd` |
| `SG1.NAD` `MS`, `MR`, `SU`, `BY` | `parties`: `reporter`, `recipient`, `supplier`, `buyer` |
| `SG4.CUX` 2 | `currency`, required as soon as there is a price or an amount |
| `SG5.LOC` 162; `SG5.DTM` 90, 91 | `location` of the lines of the group; their `periodStart`, `periodEnd`, for a report by day |
| `SG7.LIN` | One of `lines`, numbered in their order: the numbers of the message start again at each point of sale |
| `SG8.QTY` 153, 61 | `soldQuantity` (required), `returnedQuantity`, which is not deducted from it |
| `PRI` `AAE` with `RTP`; `MOA` 203 | `retailPrice`, `salesAmount`, both tax included |

- **D.96A has no document code for a sales report**: the outbound mapping sends its name in words
  (`BGM.e1.c4`), and the inbound one does not look at it.
- **Refused on the way in**: a `QTY` that is neither sold nor returned, or given twice, another
  price or amount than those of the table, a price for more than one unit or for another unit than
  the sales, a group whose `LOC` or `DTM` it does not name, and an amount in another currency than
  the report's.
- **Tax included** is what this retailer sends: D.96A does not say it. Ask your partner.

### REMADV, remittance advice

What a payment settles, so that it can be matched with the invoices. It announces the payment and
does not make it.

| In the message (D.96A) | In the canonical document |
| --- | --- |
| `BGM.e3` 9, 5, 1; `BGM.e2` | `documentFunction`; `documentNumber` |
| `DTM` 137, 138; `SG3.CUX` 2 | `issueDate`, `payment.date`; `currency` (required) |
| `SG1.NAD` `PR`, `PE` | `parties`: `payer`, `payee` |
| `MOA` 12 after `UNS` | `payment.amount`, the total (required) |
| `PAI.e1.c3` 30 or 42, 31, 20 | `payment.method`: `creditTransfer`, `directDebit`, `cheque` |
| `RFF` `PQ`; `FII` `PE` | `payment.reference`, `payment.payeeIban` |
| `SG4.DOC` 380, 381, 383, and its `DTM` 171 | One of `lines`, with its `document`: `invoice`, `creditNote`, `debitNote` |
| `SG4.MOA` 9, 12 | `dueAmount`, `paidAmount` (required) |
| `SG6.AJT`, its `MOA` 165 and its `FTX` | One of `deductions`: the reason, the amount, a note |

- **Amounts are positive**, those of a credit note too. A partner that sends them negative needs
  them turned round in its mapping: this one refuses them, as the total would come out wrong.
- **Nothing is added up.** Neither mapping checks that the lines make the total: the ERP that
  matches the payment does.
- **An amount that the table does not name is refused**, and so are the same one twice for a
  document, an amount in another currency than the payment's (`C516`, third component), a second
  currency with its rate, and the amounts of each line of an invoice (`DLI`).
- **The unknown reason of a deduction is refused.** `ZZZ` is `other`, and its note says what it is.

### PARTIN, party information

The companies and the locations a partner tells you about: where to deliver, whom to invoice.

| In the message (D.96A) | In the canonical document |
| --- | --- |
| `BGM.e3` 9 or 5; 2, 4, 3 | `listKind` `full`; `changes`, where each line gets the `action` `added`, `changed` or `removed` |
| `BGM.e2`; `DTM` 137 | `documentNumber`; `issueDate` |
| `SG2.NAD` `MS`, `MR` | `parties`: `sender`, `recipient` |
| `SG4.NAD` `BY`, `SU`, `DP`, `SF`, `IV`, `PR`, `PE`, `CO`, `WH`, `SN` | One of `lines`, with its `role`: `buyer`, `supplier`, `shipTo`, `shipFrom`, `invoicee`, `payer`, `payee`, `headOffice`, `warehouse`, `pointOfSale`. Another role is refused |
| `NAD.e4`, `e5`; `e6`, `e8`, `e9` | The `name` and the `street` of the party, their lines joined with a space; its `city`, `postalCode`, `country` |
| `SG4.DTM` 157, 36 | `validFrom`, `validTo`. Another date is refused: a change would be taken for one of today |
| `SG6.RFF` `VA`, `XA` | The `identifiers` of the party: `vat`, `siret` |
| `SG7.CTA` `OC`, `DL`, `AP`, `AR`, `IC`, and its `COM` `TE`, `EM` | One of `contacts`, with its `purpose`: `orders`, `deliveries`, `invoices`, `payments`, `edi` |

- **The action is that of the whole message** in D.96A: on the way out, a list of changes with
  several actions is refused, and is to be sent as one list per action.
- **A location in two roles is two lines**, as it is two `NAD`.
- **A name and address in free text** (`NAD.e3`) is refused, since no field says which part is the
  street. A bank account (`FII`) is not read: take it from a signed document, not from a message.
- **An e-mail address does not fit in UNOA**, which has no `@` nor lower case: the flow writes UNOC.
- **The name of a person is personal data.** Name a service wherever there is one, and keep the
  files no longer than you need ([retention](../contracts/retention/README.md)).

### IFTMIN, transport instruction

What a shipper asks its carrier to move. One message is one consignment.

| In the message (D.96A) | In the canonical document |
| --- | --- |
| `BGM.e3` 9, 5, 1; `BGM.e2` | `documentFunction`; `documentNumber` |
| `DTM` 137, 200, 2 | `issueDate`, `pickupDate`, `deliveryDate` |
| `TSR.e3` 1, 3 | `serviceLevel`: `express`, `standard` |
| `SG6.CPI.e3` P, C, B | `chargesPaidBy`: `consignor`, `consignee`, `thirdParty` |
| `SG11.NAD` `CZ`, `CA`, `CN`, `SF`, `DP`, `FP` | `parties`: `consignor`, `carrier`, `consignee`, `shipFrom`, `shipTo`, `freightPayer`, with their names and addresses |
| `SG12.CTA` `DL`, and its `COM` `TE`, `EM` | `deliveryContact` |
| `SG3.RFF` `ON`, `AAK`, `CT`, and its `DTM` 171; `FTX` | `references`, with their date; `notes`, whatever their subject |
| `SG18.GID`, its number of packages and their type `PX`, `CT`, `CN` | One of `lines`: `pallet`, `carton`, `container` |
| `SG18.FTX` `AAA`; `SG20.MEA` `WT` `G`, `VOL` | `description`, `grossWeight`, `volume` of the line |
| `SG23.GIN` `BJ` | `sscc` of the line, never more than its packages |
| `CNT` 7, 11, 26 | `totals`: `grossWeight`, `packageCount`, `volume` |

- **The carrier does what the message says, so nothing of it is left out in silence.** The mapping
  walks the whole message, down to the component, against two of its lookup tables. `read` lists the
  places it reads, and `leftOut` those that change nothing of what is asked: code lists, languages,
  the region of an address. A message that has anything else is refused, with the place:
  `SG6.MOA` (cash on delivery), `SG18.SG23.PCI.e2` (shipping marks), `TSR.e4` (the nature of the
  cargo), `SG37` (a container). Dangerous goods (`DGS`), a temperature (`TMP`, `RNG`) and handling
  instructions (`HAN`) are refused in words. When a partner sends one of them, map it, or add it to
  `leftOut` if the carrier can do without.
- **The packages are counted**: a total that is not the sum of the lines is refused, as a package
  would be left on the dock. So are a label given twice and packages inside packages. The weights
  are copied and not added up.
- **By road only**: the flow writes mode 3 of UN/ECE Recommendation 19 in `TDT`, and reads 3 or 30,
  which EANCOM writes. Another mode and a second leg are refused; a message that does not give its
  mode is read as one by road.
- **Dates only**: the time of a collection or a delivery is refused in both directions, as neither
  the message of this partner nor the file of the ERP has a place for it.
- **The whole of the charges has one payer** (`CPI` 17). A third party (B) is named by a `NAD` `FP`,
  and then only.
- **Names and addresses go through**, where the other messages keep the GLN only: a driver needs
  them, and a consignee may have no GLN at all. The consignor, the carrier and the consignee are
  required. The name of a person is personal data: give a dock or a service as the contact.

## JSONata cheat sheet

Each result below was computed by the runner on the message above, with
`lookups: { units: { PCE: ST } }`.

| To | Write | Gives |
| --- | --- | --- |
| Read an element | `BGM.e2` | `"PO-0001"` |
| Read a component | `BGM.e1.c1` | `"220"` |
| Pick a repetition by its qualifier | `DTM[e1.c1 = "137"].e1.c2` | `"20301015"` |
| Pick a party by its role | `SG2[NAD.e1 = "BY"].NAD.e2.c1` | `"9520000000011"` |
| Turn a `102` date into ISO 8601 | `$fromMillis($toMillis(d, "[Y0001][M01][D01]"), "[Y0001]-[M01]-[D01]")` | `"2030-10-15"` for `d` = `"20301015"`; `EXPRESSION_FAILED` for `"20301315"` |
| The same, with substrings | `$substring(d, 0, 4) & "-" & $substring(d, 4, 2) & "-" & $substring(d, 6, 2)` | `"2030-10-15"` |
| Translate a code | `$lookup($lookups.units, SG25[0].QTY[0].e1.c3)` | `"ST"` |
| A default value | `CUX[0].e1.c2 ?? "EUR"` | `"EUR"` (no CUX) |
| Fail when a value is missing | `BGM.e9 ?? $error("BGM has no element 9")` | `EXPRESSION_FAILED` |
| Always get an array | `DTM.e1.c2[]` | `["20301015"]` |
| Test that a value is there | `$exists(BGM.e4)` | `false` |
| Choose between two values | `SG2[0].NAD.e1 = "BY" ? "buyer" : "other"` | `"buyer"` |
| Count | `$count(SG25)` | `1` |
| A number, where the target is one | `$number(LIN.e1)` (in a `forEach` of `SG25`) | `1` |
| The position of an item, from 1 | `$index + 1` (in a `forEach`) | `1` |
| Read the document from an item | `$root.BGM.e2` (in a `forEach`) | `"PO-0001"` |
| What UNB and UNH say | `interchange.sender.id`, `message.type & " " & message.version & message.release` | `"9520000000011"`, `"ORDERS D96A"` |
| A decimal comma to a point | `$replace("12,50", ",", ".")` | `"12.50"` |
| Pad with zeros | `$pad("12", -6, "0")` | `"000012"` |
| Trim and join | `$trim("  A  B ")`, `$join(SG2.NAD.e1, ",")` | `"A B"`, `"BY,SU"` |
| Build a text from values (JSONata 2.3) | `«Order {BGM.e2}»` | `"Order PO-0001"` |

Pitfalls:

- **`$sum` and arithmetic go through floating point.** `$sum(...)` of quantities gives the number
  `10`, and `0.1 + 0.2` is not `0.3`. Copy amounts from the message; compute totals only where a
  rounding error cannot reach an invoice, or check them in a fixture.
- **Looking for the rows of each line among all the rows is quadratic**: `$root.taxes[line = $n]` in
  a `forEach` of 2,000 lines reads 2,000 rows 2,000 times, and a document has one second. Group
  them once, in the `forEach` itself, which then gives each line with its rows:
  `($byLine := taxes{$string(line): [$]}; lines.{"row": $, "taxes": $lookup($byLine, $string(line))})`.
  Keep `function` out of an expression that groups: with one, more than a few hundred groups fail
  with `TOO_DEEP` ([#724](https://github.com/imapanda/libredi/issues/724)).
- **A filter with `$not` lets a missing value through** when the path before it has several steps:
  `SG37.RNG[$not(e1 = "4")]` gives one nothing for each `SG37` without `RNG`, and two of them make
  `$exists(...)` true. Put the path in parentheses: `(SG37.RNG)[$not(e1 = "4")]`.
- **A comparison is between text.** `e1.c2 = 10` is false when `c2` is `"10"`: write
  `e1.c2 = "10"`, or `$number(e1.c2) = 10`.
- **A date that does not exist fails the document.** `$toMillis` refuses `"20300231"` read with
  `[Y0001][M01][D01]`, a 13th month or a `25:00`, with a picture or without one
  (`EXPRESSION_FAILED`), where JSONata's own would move it to another day. A date in another
  layout than the picture (`"2030-10-15"` for `[Y0001][M01][D01]`) gives nothing and the field is
  left out: add `?? $error("...")` where it must be there.
- **A two-digit year (`[Y01]`) is read in the 1900s**: `"301015"` gives 15 October 1930. Read the
  century too (`[Y0001]`), or add it (`"20" & d`).
- **A hyphen or a space in a name needs backticks**: `` `order-number` ``. Without them,
  `order-number` is a subtraction and gives nothing.
- **A function without parentheses** (`$string` instead of `$string(x)`) is refused as output,
  with `EXPRESSION_FAILED`.
- **Numbers come with a point** when read from EDIFACT, whatever decimal mark the UNA string
  declares: a file whose UNA declares a comma gives `"12.50"` for `12,50`
  ([#235](https://github.com/imapanda/libredi/issues/235)). They come in the form of a canonical
  decimal: `012` gives `"12"`, `02.50` `"2.50"`, `24.` `"24"` and `.5` `"0.5"`, with no other
  digit changed ([#534](https://github.com/imapanda/libredi/issues/534)). A number whose mark nobody
  declared and that could separate thousands (`1,500`) fails the file (`AMBIGUOUS_NUMBER`), and with
  a partner rule that lets it through comes as it is written. This holds for the data elements of
  type `n` in the registry: a value of type `an`, such as a quantity in some
  directories, stays as written. They stay text: `$number()` turns them into numbers.

## What the sandbox refuses

`$eval`, `$now`, `$millis`, `$random` and `$shuffle` are not available: the result must depend on
the input alone. An expression reads its input and its lookup tables, and nothing else: no file,
no network, no environment.

A document is also stopped by limits, far above what a message needs: 1 second for all its fields, a
list of 1,000,000 items, a string of 1,000,000 characters, an output of 10,000,000 characters of
JSON and a list or an object of 20,000,000 on the way, 100 levels of nesting, 128 MiB of memory. A
mapping has at most 2,000 fields, and an expression 1,000 characters. The error names the limit,
`A list may have at most 1000000 items (limit maxSequence)`, and
[`@libredi/mapping`](../packages/mapping/README.md#what-a-run-may-cost) lists them with their codes.

The lookup tables cannot be changed by an expression: each compiled mapping reads its own frozen
copy, so a document never changes the output of the next ones
([#539](https://github.com/imapanda/libredi/issues/539)).

## The canonical document is checked on every message

What an `inbound` mapping gives must be a valid document of the type and version its
`flow.canonical` names ([contracts/canonical](../contracts/canonical/README.md#where-a-document-is-checked)).
On the fixtures, `libredi test` says so with `FIXTURE_INVALID`; on a message, the message fails with
`CANONICAL_INVALID`, the place, the rule and the schema, and the next mapping never runs. So:

- **An expression that gives nothing leaves its field out.** Where the schema needs the field, that
  is now an error of its own, and `?? $error("...")` is only worth writing for a better sentence
  (`"invoice " & number & " has no T row"`).
- **Copying a value copies its layout.** A date the ERP writes `25/10/2030` is refused as a canonical
  date: turn it into `2030-10-25` in the mapping.
- **Add the file that failed to the fixtures**, then correct the mapping: the fixtures showed the
  paths you knew.

## Checking the parties of a message

A mapping reads the parties of a message (`NAD` with its party function, `BY`, `SU`...) but does
not decide which ones are acceptable. A flow can: it checks the parties of a message against the
flow's expected parties, listed under `parties` in the flow file, by environment, with the
identifiers each party may have ([contracts/flow](../contracts/flow/README.md#the-expected-parties)).
The check runs before the mapping inbound and after it outbound, and a message whose parties do not
match fails with `MISSING_PARTY` or `UNEXPECTED_PARTY`: the mapping never sees it. Keep the
mapping free of such checks (no `$error` on a GLN), so that the list of a partner's parties lives in
one place, per environment.

## Testing and reviewing

- `libredi test <mapping>` runs every fixture in the sandbox and shows each difference with its
  path and the line of its expression, and, when an expression fails, what it read, what that gave
  and what to change ([CLI](../packages/cli/README.md#libredi-test), [errors of a
  mapping](validation-errors.md#errors-of-a-mapping)); the local MCP server has the same tool,
  `test_mapping` ([Local MCP server](mcp-local.md)). A fixture also fails (`FIXTURE_INVALID`)
  when its canonical side is not a valid canonical document, or when the input of an inbound
  EDIFACT mapping holds a value that is not text, which no message gives; the promotion gate
  checks the same ([fixtures](../contracts/mapping/README.md#fixtures)).
- Start the file with the `yaml-language-server` comment so that an editor checks it as you type.
- No YAML anchors or merge keys; quote lookup keys and values (`"01"`, not `01`).
- A reviewer reads every field of `medium` and `low` confidence, checks each `specRef` against the
  partner's guide, and adds a fixture for each case the guide describes (a missing optional
  segment, several repetitions, an unknown code).
