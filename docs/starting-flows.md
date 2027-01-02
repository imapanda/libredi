# Starting flows for a first production

The messages a first production usually needs, and where to start for each: a reference flow of
[`examples/flows`](../examples/README.md) to copy, or a setting when the worker does it alone. The
reference flows are complete (flow file, mappings with fixtures, ERP format, sample files) and
tested on every change, against fictitious partners and the hand-written registries of the sample
corpus ([ADR 7](adr/0007-standards-licensing.md): no data derived from the UN/EDIFACT directories
is in the repository; build your registries on your machine with `libredi registry build`).

## As a supplier: a retailer orders from you

| You need | Start from | Chain |
| --- | --- | --- |
| Orders in | [`orders-to-csv`](../examples/flows/orders-to-csv) | ORDERS D.96A → canonical order → CSV of the ERP |
| Order responses out | [`csv-to-ordrsp`](../examples/flows/csv-to-ordrsp) | CSV of the ERP → canonical order response → ORDRSP D.96A |
| Despatch advices out | [`csv-to-desadv`](../examples/flows/csv-to-desadv) | CSV of the ERP → canonical despatch advice → DESADV D.96A |
| Order changes in | [`ordchg-to-csv`](../examples/flows/ordchg-to-csv) | ORDCHG D.96A → canonical order change → CSV of the ERP |
| Receiving advices in | [`recadv-to-csv`](../examples/flows/recadv-to-csv) | RECADV D.96A → canonical receiving advice → CSV of the customer receipts |
| Price lists out | [`csv-to-pricat`](../examples/flows/csv-to-pricat) | CSV of the ERP (H, L and P rows) → canonical price catalogue → PRICAT D.96A |
| Stock and sales of a retailer in | [`invrpt-to-csv`](../examples/flows/invrpt-to-csv), [`slsrpt-to-csv`](../examples/flows/slsrpt-to-csv) | INVRPT or SLSRPT D.96A → canonical report → CSV of the ERP |
| Invoices and credit notes out | [`csv-to-invoic`](../examples/flows/csv-to-invoic) | CSV of the ERP (H, L and T rows) → canonical invoice → INVOIC D.96A |
| Remittance advices in | [`remadv-to-csv`](../examples/flows/remadv-to-csv) | REMADV D.96A → canonical remittance advice → CSV of the customer payments |
| Depots, stores and addresses of a retailer in | [`partin-to-csv`](../examples/flows/partin-to-csv) | PARTIN D.96A → canonical party information → CSV of the partner locations |
| Transport instructions to a carrier out | [`csv-to-iftmin`](../examples/flows/csv-to-iftmin) | CSV of the shipments (H, A, R, N, L and S rows) → canonical transport instruction → IFTMIN D.96A |
| CONTRL out, for the orders | A setting of the inbound flow | Below |
| CONTRL in, for what you send | A setting and an endpoint | Below |

## As a buyer: your suppliers answer, deliver and invoice

| You need | Start from | Chain |
| --- | --- | --- |
| Order responses in | [`ordrsp-to-csv`](../examples/flows/ordrsp-to-csv) | ORDRSP D.96A → canonical order response → CSV of the ERP |
| Order changes out | [`csv-to-ordchg`](../examples/flows/csv-to-ordchg) | CSV of the ERP → canonical order change → ORDCHG D.96A |
| Despatch advices in | [`desadv-to-csv`](../examples/flows/desadv-to-csv) | DESADV D.96A → canonical despatch advice → CSV of the expected receipts |
| Receiving advices out | [`csv-to-recadv`](../examples/flows/csv-to-recadv) | CSV of the goods received → canonical receiving advice → RECADV D.96A |
| Price lists in | [`pricat-to-csv`](../examples/flows/pricat-to-csv) | PRICAT D.96A → canonical price catalogue → CSV of the supplier prices |
| Your stock and sales out | [`csv-to-invrpt`](../examples/flows/csv-to-invrpt), [`csv-to-slsrpt`](../examples/flows/csv-to-slsrpt) | CSV of the ERP → canonical report → INVRPT or SLSRPT D.96A |
| Invoices in | [`invoic-to-csv`](../examples/flows/invoic-to-csv) | INVOIC D.96A → canonical invoice → CSV of the supplier invoices |
| Remittance advices out | [`csv-to-remadv`](../examples/flows/csv-to-remadv) | CSV of the supplier payments → canonical remittance advice → REMADV D.96A |
| Your depots, stores and addresses out | [`csv-to-partin`](../examples/flows/csv-to-partin) | CSV of the ERP → canonical party information → PARTIN D.96A |

A carrier starts from [`iftmin-to-csv`](../examples/flows/iftmin-to-csv): IFTMIN D.96A → canonical
transport instruction → CSV of the transport orders.

A supplier that reports its own stock to a retailer uses the same two INVRPT flows, the other way
round: the report says who holds the stock, not who sells.

`csv-to-invoic` and `invoic-to-csv` are the two sides of the same invoice: the INVOIC the first
writes is the one the second reads, but for the names and addresses of the parties, which the
supplier's ERP file does not carry.

## CONTRL, both ways

No mapping is needed: the worker writes and reads CONTRL itself, from the validation it already
does. It needs the registry of the message's directory, as for any validation: a message it has no
registry for is acknowledged as rejected.

- **Out, for the interchanges a partner sends you**: import the inbound flow with an
  acknowledgement endpoint, `libredi flow import ... --acknowledgements <the partner's endpoint>`
  ([partner onboarding](partner-onboarding.md)). For each interchange that asks for one (UNB 0031 =
  1), the worker writes a CONTRL from its validation (accepted, or rejected with the segments and
  codes at fault), numbers it with the interchange counter of the partner, and sends it. An
  interchange that does not ask gets none. In the test environment every CONTRL is marked as a test
  (UNB 0035), as every interchange you send is; in production, only that of a test.
- **In, for the interchanges you send**: ask for it in the outbound flow's envelope
  (`acknowledgementRequest`, [flow files](../examples/README.md#flow-files)), and let the
  partner's CONTRL arrive through one of its endpoints. The worker matches it with the
  interchanges sent and delivered to that partner (by reference and parties, once its sender is
  one of the partner's identifiers): accepted, the message moves to `acknowledged`; rejected, to
  `failed` with the partner's reasons in plain words. A CONTRL that names nothing sent fails with
  `CONTRL_NOT_MATCHED`. An interchange left without its CONTRL raises the alert
  `LibrediAcknowledgementsOverdue` ([operations](operations.md)).

## From a reference flow to yours

1. **Copy the folder** of the closest reference flow, and give the flow and its mappings their
   own names.
2. **The partner's side**: the GLNs and qualifiers of the envelope, the association code, the
   lookups (units, qualifiers, codes) and the segments the partner's guide asks for or refuses.
   Check its sample files with `libredi inspect` against your registries, and your mapping with
   `libredi test` ([partner onboarding](partner-onboarding.md)).
3. **The ERP's side**: the ERP format (separator, decimal mark, encoding, columns) and the ERP
   mapping, so that a real export of the ERP reads, and that what is written imports.
4. **The fixtures**: replace the reference files by anonymized files of your own, and run
   `libredi convert` until the output is the one expected, byte for byte. Keep them, and the
   fixtures of the mappings: they are the tests of the flow.
5. **Install it**: import the folder through the api with `libredi flow import`, with the
   partner and the endpoints its files come through and go to; the worker runs the flows the api
   stores ([partner onboarding](partner-onboarding.md), [install](install.md)).
