# Examples

## Reference flows

Flows, each complete in its folder, that show how a file goes from a partner to the ERP and back.
[Starting flows](../docs/starting-flows.md) says which to start from for what a first production
needs, CONTRL included.
The partners, companies, products and numbers are fictitious, like the
[sample corpus](../samples/edifact/README.md).

| Flow | Direction | Chain |
| --- | --- | --- |
| [`orders-to-csv`](flows/orders-to-csv) | inbound | ORDERS D.96A → partner mapping → canonical order → CSV of the ERP (header and line rows) |
| [`orders-to-json`](flows/orders-to-json) | inbound | ORDERS D.96A → partner mapping → canonical order → JSON of the ERP (the same orders, for an ERP that imports JSON) |
| [`csv-to-ordrsp`](flows/csv-to-ordrsp) | outbound | CSV of the ERP → ERP mapping → canonical order response → partner mapping → ORDRSP D.96A |
| [`csv-to-desadv`](flows/csv-to-desadv) | outbound | CSV of the ERP → ERP mapping → canonical despatch advice → partner mapping → DESADV D.96A |
| [`xml-to-desadv`](flows/xml-to-desadv) | outbound | XML of the ERP (pallets that hold their lines) → ERP mapping → canonical despatch advice → partner mapping → DESADV D.96A |
| [`csv-to-invoic`](flows/csv-to-invoic) | outbound | CSV of the customer invoices of the ERP (an H row, L rows and T rows per invoice) → ERP mapping → canonical invoice or credit note → partner mapping → INVOIC D.96A, the message that `invoic-to-csv` reads |
| [`ordrsp-to-csv`](flows/ordrsp-to-csv) | inbound | ORDRSP D.96A of a supplier → partner mapping → canonical order response → ERP mapping → CSV of the ERP (the order it answers, and per line the ordered and confirmed quantities) |
| [`desadv-to-csv`](flows/desadv-to-csv) | inbound | DESADV D.96A of a supplier → partner mapping → canonical despatch advice → ERP mapping → CSV of the expected receipts (a row per line and pallet, with its SSCC and the quantity it holds) |
| [`invoic-to-csv`](flows/invoic-to-csv) | inbound | INVOIC D.96A of a supplier → partner mapping → canonical invoice or credit note → ERP mapping → CSV of the supplier invoices (totals, lines, discounts and charges on the whole, one row per VAT rate, what was paid in advance, the invoice a credit note refers to) |
| [`invoic-to-einvoice`](flows/invoic-to-einvoice) | inbound | INVOIC D.96A the company sends its customers, the parties named by GLN only → partner mapping → canonical invoice or credit note → completed and checked ([e-invoice format](../contracts/erp-formats/README.md#e-invoice)) → UBL 2.1, one file per invoice |
| [`recadv-to-csv`](flows/recadv-to-csv) | inbound | RECADV D.96A of a retailer → partner mapping → canonical receiving advice → ERP mapping → CSV of the customer receipts (per line what was received and accepted, and a row per discrepancy) |
| [`csv-to-recadv`](flows/csv-to-recadv) | outbound | CSV of the goods received → ERP mapping → canonical receiving advice → partner mapping → RECADV D.96A, the message that `recadv-to-csv` reads |
| [`ordchg-to-csv`](flows/ordchg-to-csv) | inbound | ORDCHG D.96A of a distributor → partner mapping → canonical order change → ERP mapping → CSV of the order changes (the lines added, changed or cancelled, or the whole order cancelled) |
| [`csv-to-ordchg`](flows/csv-to-ordchg) | outbound | CSV of the order changes of a buyer's ERP → ERP mapping → canonical order change → partner mapping → ORDCHG D.96A, the message that `ordchg-to-csv` reads |
| [`pricat-to-csv`](flows/pricat-to-csv) | inbound | PRICAT D.96A of a supplier → partner mapping → canonical price catalogue → ERP mapping → CSV of the supplier prices (products, and their net, gross, promotional and retail prices) |
| [`csv-to-pricat`](flows/csv-to-pricat) | outbound | CSV of the price lists of the ERP → ERP mapping → canonical price catalogue → partner mapping → PRICAT D.96A, the message that `pricat-to-csv` reads |
| [`invrpt-to-csv`](flows/invrpt-to-csv) | inbound | INVRPT D.96A of a retailer → partner mapping → canonical inventory report → ERP mapping → CSV of the partner stock (a row per product, location and state of the stock) |
| [`csv-to-invrpt`](flows/csv-to-invrpt) | outbound | CSV of the stock of the ERP → ERP mapping → canonical inventory report → partner mapping → INVRPT D.96A, the message that `invrpt-to-csv` reads |
| [`slsrpt-to-csv`](flows/slsrpt-to-csv) | inbound | SLSRPT D.96A of a retailer → partner mapping → canonical sales report → ERP mapping → CSV of the partner sales (a row per product and point of sale) |
| [`csv-to-slsrpt`](flows/csv-to-slsrpt) | outbound | CSV of the sales of the ERP → ERP mapping → canonical sales report → partner mapping → SLSRPT D.96A, the message that `slsrpt-to-csv` reads |
| [`remadv-to-csv`](flows/remadv-to-csv) | inbound | REMADV D.96A of a retailer → partner mapping → canonical remittance advice → ERP mapping → CSV of the customer payments (a payment, the documents it settles, the deductions) |
| [`csv-to-remadv`](flows/csv-to-remadv) | outbound | CSV of the supplier payments of the ERP → ERP mapping → canonical remittance advice → partner mapping → REMADV D.96A, the message that `remadv-to-csv` reads |
| [`partin-to-csv`](flows/partin-to-csv) | inbound | PARTIN D.96A of a retailer → partner mapping → canonical party information → ERP mapping → CSV of the partner locations (a row per company or location and role) |
| [`csv-to-partin`](flows/csv-to-partin) | outbound | CSV of the locations of the ERP → ERP mapping → canonical party information → partner mapping → PARTIN D.96A, the message that `partin-to-csv` reads |
| [`iftmin-to-csv`](flows/iftmin-to-csv) | inbound | IFTMIN D.96A of a shipper → partner mapping → canonical transport instruction → ERP mapping → CSV of the transport orders of a carrier (a header, its parties with their addresses, references, notes, goods and SSCC) |
| [`csv-to-iftmin`](flows/csv-to-iftmin) | outbound | CSV of the shipments of the ERP → ERP mapping → canonical transport instruction → partner mapping → IFTMIN D.96A, the message that `iftmin-to-csv` reads |

From RECADV on, each message has both directions with one layout of the ERP file, so a file that
goes out and comes back is the same, byte for byte:
`packages/cli/src/reference-messages.test.ts` checks it, with what each message is refused for.
The [mapping reference](../docs/mapping-reference.md#message-types) says what each mapping reads.

**A flow stops at what it would get wrong.** A file of the partner or of the ERP that says
something the other side has no place for (a cancellation, free goods on an order, a price for a
hundred, two dates where one is read) fails with a sentence that names it, rather than be booked
without it. Each case is in `packages/cli/src/reference-refusals.test.ts`, and what is not there is
not checked: a line to be delivered elsewhere, or an order named on a line of an invoice, is not
looked at. When you copy a flow, keep these checks, or give what they refuse a column of its own,
and read your own files with your partner's guide beside them.

Each folder holds:

- `flow.yaml`, the flow file (below);
- the mappings ([`contracts/mapping`](../contracts/mapping/README.md)), each with fixtures of its
  own: the **partner mapping** between the EDIFACT message, laid out as in
  [EDIFACT messages](../contracts/mapping/README.md#edifact-messages), and the
  [canonical document](../contracts/canonical/README.md); and, when the ERP file is not the
  canonical document itself, an **ERP mapping** between the rows of the ERP file and the
  canonical document;
- the ERP format ([`contracts/erp-formats`](../contracts/erp-formats/README.md));
- `fixtures/`, the files a conversion reads and the files it must give, byte for byte;
- in `invoic-to-einvoice` only, `cases/`: thirteen other INVOIC messages, which the CI converts to both
  syntaxes and gives to the
  [official EN 16931 rules](../packages/einvoice/README.md#check-the-invoices-against-the-official-en-16931-rules).

Run a flow with [`libredi convert`](../packages/cli/README.md#libredi-convert):

```bash
pnpm --filter @libredi/cli libredi convert examples/flows/orders-to-csv/fixtures/po-0100.edi \
  --flow examples/flows/orders-to-csv/flow.yaml --registry ~/.local/share/libredi/registry
pnpm --filter @libredi/cli libredi convert examples/flows/csv-to-ordrsp/fixtures/ors-1000.csv \
  --flow examples/flows/csv-to-ordrsp/flow.yaml --registry ~/.local/share/libredi/registry \
  --reference IC000900 --output ors-1000.edi
```

The registry is the one `libredi registry build` writes from the UN/ECE directories, on your
machine ([ADR 7](../docs/adr/0007-standards-licensing.md)). The CI runs every fixture against
the hand-written registries of the sample corpus instead (`packages/cli/src/flows.test.ts`): the
messages are valid against them. To check them against the real directories, give the tests your
registries: `LIBREDI_REGISTRIES=<d96a.json>,<d01b.json> pnpm --filter @libredi/cli test`.
For an inbound flow, the CI also checks that the canonical document its partner mapping gives
for each fixture follows the [canonical schemas](../contracts/canonical/README.md). The
INVOIC message, its money amounts (MOA) and its duties and taxes (TAX) were added to those
registries for `invoic-to-csv`, in the EANCOM style of the fixture, with only the components
the fixture uses and invented lengths and repetitions.

## Flow files

A flow file says which mappings and which ERP format a conversion chains, and, outbound, what the
envelope of the interchange says. Its format is the contract [`contracts/flow`](../contracts/flow/README.md),
which also says what is checked when a flow is loaded and how a flow file matches the flow records
of the api service.

```yaml
formatVersion: 1
name: ERP order confirmations to the distributor
mappings:                       # in the order they run
  - order-confirmation.mapping.yaml
  - ordrsp.mapping.yaml
format: order-confirmation.csv.yaml
message:                        # optional
  agency: UN                    # default UN
  associationCode: EAN008       # fifth part of the message identifier of UNH
envelope:                       # outbound only
  syntax: { identifier: UNOA, version: 3 }
  sender: { id: "9520000000035", qualifier: "14" }
  recipient: { id: "9520000000011", qualifier: "14" }
  lineBreak: lf                 # lf or crlf; none by default
fixtures:
  - name: a confirmation of three lines
    input: { order-confirmation.csv: fixtures/ors-1000.csv }
    reference: IC000900          # outbound: the interchange control reference
    preparedAt: "2030-10-16T09:00"
    expected: fixtures/ors-1000.edi
```

- **`mappings`** has one partner mapping, of an EDIFACT message: first in an inbound flow, last
  in an outbound one, which is what its `flow.direction` says. The other mappings are ERP
  mappings going the other way (an outbound one after an inbound partner mapping), all for the
  same canonical document. The message type and version (`ORDRSP`, `D.96A`) are those of the
  partner mapping.
- **`format`** is an ERP format. An outbound flow reads ERP files, so its format is CSV,
  fixed-width, or a JSON or XML format with the `fields` and `records` that describe the file.
- **`envelope`** is what UNB says: `syntax` (UNOA, UNOB, UNOC or UNOW, which is also the
  character set, and version 3 or 4), `sender` and `recipient` (`id`, `qualifier`,
  `routingAddress`), and optionally `applicationReference`, `acknowledgementRequest`, `test`,
  `una` (default true) and `lineBreak`. The interchange reference and the date and time change
  with each interchange: `libredi convert` takes them as options. Messages are numbered 1, 2...
  in the interchange.
- **`fixtures`**: inbound, `input` is the EDIFACT file and `expected` the files of the format by
  name; outbound, `input` is the files of the format by name and `expected` the EDIFACT file,
  with the `reference` and `preparedAt` it was built with. Paths are relative to the flow file.

A flow file names files to read wherever they are, and its mappings run code, in the sandbox:
run the flows you trust, as you would a script.

Fixture files are kept byte for byte (`.gitattributes`, `.editorconfig`): an ERP file may have
CRLF, a byte order mark or another character set.

## Onboarding a partner

[`onboarding/fictitious-grocer`](onboarding/fictitious-grocer) is an invented partner to try the
way from a specification to a flow in test with an AI assistant
([partner onboarding](../docs/partner-onboarding.md#from-a-specification-to-a-flow-in-test-a-walkthrough)):

- `specification.txt`, a three-page guide for its ORDERS D.96A, pages cut at form feeds;
- `samples/`, two sample orders: one with a requested delivery date, one without and with a line
  sold by weight;
- `draft/mapping.yaml`, what an assistant drafts from them through the local MCP server: every
  field with its confidence and the page it comes from, a fixture for each sample.

The ERP side is the format of [`orders-to-csv`](flows/orders-to-csv), as a company keeps one ERP
format for all its partners. `services/api/src/onboarding.test.ts` runs the whole way.
