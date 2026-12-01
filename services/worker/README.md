# worker

Moves messages through their lifecycle ([architecture](../../docs/architecture.md),
[#85](https://github.com/imapanda/libredi/issues/85)). Today the service starts, answers its health
check and stops cleanly; its pipeline (`src/pipeline`) is written and tested, and is wired into the
service once the data model (#237), the archive (#229) and the translator (#254) are merged.

## The pipeline of an inbound message

One job per step, on the `messages` queue of [`@libredi/queue`](../../packages/queue/README.md), as
`libredi convert` does them in one go:

| Job | From → to | Does |
| --- | --- | --- |
| `message.parse` | `received` → `parsed` → `validated` | Validates the file with the registries of its flow. An error of syntax or envelope fails it at `received`, an error of structure or data at `parsed`, a message of another type than the flow reads too. Each message of the file is read as a document ([`readMessage`](../../packages/edifact/README.md)) and archived |
| `message.map` | `validated` → `mapped` | Runs the mappings of the flow on each document through the translator, by archive reference. The transition records the flow and the mapping versions. A mapping that fails on the document fails the message; a translator that does not answer is retried |
| `message.render` | `mapped` | Writes the ERP files with [`@libredi/erp-formats`](../../packages/erp-formats/README.md), archives them, records them on the message, and sends one `transport.deliver` job per file to the connectors (`connectors_deliver` queue, #311) |

- **Idempotent.** A job delivered again (a retry, a lease that ended after the commit) finds the
  message past its step and does nothing: the store records a move only from the state it
  expects, and the ERP files only once.
- **One transaction per step.** The next job is sent with the client of the job's transaction,
  and the queue removes the job in that transaction, fenced by its attempt: a step commits with
  its next job, or not at all. The stores of the data model will write through the same client;
  the in-memory stores of `src/pipeline/memory.ts`, for the tests, cannot.
- **Ports.** `MessageStore`, `Archive`, `Translator` and `Flows` (`src/pipeline/ports.ts`) are
  what the pipeline needs of the rest of Libredi; `LocalTranslator` runs the same evaluator as
  the translator service, in the process.
- **The connectors deliver.** The worker never reaches a partner or an ERP: it hands each file to
  the connectors by reference, with the endpoint of the flow.

## The pipeline of an outbound message

The same jobs, for a flow whose `direction` is `outbound` (ERP files to the partner):

| Job | From → to | Does |
| --- | --- | --- |
| `message.parse` | `received` → `parsed` → `validated` | Reads the ERP file with the format of the flow (CSV or fixed width) into documents, and archives them. A file the format cannot read fails at `received`, a file without a document at `parsed` |
| `message.map` | `validated` → `mapped` | The mappings of the flow (the ERP mappings, then the partner's), through the translator |
| `message.render` | `mapped` | Builds one interchange ([`buildInterchange`](../../packages/edifact/README.md)) with the envelope of the flow, the next control reference and the time, checks it with the registries, archives it as `<reference>.edi`, and sends it to the connectors with `transport.deliver` |

- **Numbering without gaps.** The interchange is first built and checked with a provisional
  reference; only one that will leave takes the next control reference from the `References`
  port (`api.allocate_reference` of the data model, which locks the counter in the job's
  transaction), so a refused interchange, or a step that rolls back, spends no number.
- **Nothing invalid leaves.** An interchange that the registries refuse, or that the mapping
  cannot make, fails the message at `mapped` with the reason.

## Tests

`src/pipeline/pipeline.test.ts` runs the pipeline on pgmq in PGlite, with the in-memory stores:

- the reference flow [`orders-to-csv`](../../examples/README.md): its fictitious ORDERS
  goes from `received` to one `transport.deliver` job whose archived file is, byte for byte, the
  CSV the flow expects;
- every job delivered again: nothing is done twice (no transition, no translator call, no second
  delivery);
- a file with a wrong UNT count fails at `received`, one without a mandatory segment at `parsed`;
- a mapping that fails fails the message with the mapping in its error;
- a translator that does not answer: retried, then the message goes on;
- a job for a message that is not known: dead-lettered.

`src/pipeline/outbound.test.ts`:

- the reference flows [`csv-to-ordrsp`](../../examples/flows/csv-to-ordrsp/flow.yaml) and
  [`csv-to-desadv`](../../examples/flows/csv-to-desadv/flow.yaml): the ERP file of each fixture
  becomes one `transport.deliver` whose archived interchange is, byte for byte, the fixture's
  EDIFACT, with its reference and date;
- three interchanges numbered one after the other, a render job delivered again spending no
  number;
- an ERP file the format cannot read fails at `received`;
- an interchange the registries refuse fails at `mapped`, leaves nothing, and the next one takes
  the first number.
