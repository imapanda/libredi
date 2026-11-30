# @libredi/flows

Flows ([`contracts/flow`](../../contracts/flow/README.md)): a chain of mappings and an ERP format,
checked against each other, and the conversions they run, bytes in and bytes out. The command line
(`libredi convert`) and the translator service share it: the first reads the documents of a flow
from files, the second from its requests.

```ts
import { buildFlow, convertInbound, convertOutbound } from "@libredi/flows";

const flow = buildFlow(definition, [{ name: "orders.mapping.yaml", document }], { name: "orders.csv.yaml", document: format });
const files = await convertInbound(flow, edifactBytes, registries, pool); // [{ name, bytes }]
const edifact = await convertOutbound(flow, { "orders.csv": bytes }, registries, pool, { reference, preparedAt });
```

- `buildFlow(definition, mappings, format)` checks each mapping against its schema, the chain (one
  partner mapping, first inbound and last outbound, ERP mappings the other way, one canonical
  document type), the format against the mapping next to it or against the canonical document, and
  what depends on the direction. It throws a `FlowError` that names the document and the reason.
- `convertInbound` and `convertOutbound` validate the EDIFACT side against the registries in both
  directions, run the mappings in the worker pool of `@libredi/mapping`, and throw a
  `ConvertError` with the stage (`input`, `mapping`, `output`) and a message for a person.
- The schemas of `contracts/` are imported, not read from disk, so that a bundled service carries
  them. Nothing here reads or writes a file.
