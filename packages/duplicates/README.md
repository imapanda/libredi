# @libredi/duplicates

Duplicate detection at intake ([ADR 5](../../docs/adr/0005-postgresql-as-the-only-stateful-backbone.md),
reliability rule 3): a message is a duplicate when its content, or one of its interchanges, was
already received as an original. A duplicate is recorded and flagged, never processed.

```ts
import { checkIntake, MemoryDuplicateStore } from "@libredi/duplicates";

const verdict = await checkIntake(store, {
  messageId, environment: "production", direction: "inbound", partnerId,
  contentSha256, interchanges: [{ sender, recipient, controlReference: "IC000101" }],
});
if (verdict.duplicate) {
  // record the message as `duplicate` of verdict.duplicateOf, and stop: it is not processed
}
```

## The rules

| Key | Made of | A duplicate is |
| --- | --- | --- |
| content | environment, direction, partner, SHA-256 of the bytes | the same file again from the same partner |
| interchange | environment, direction, sender and recipient (UNB S002, S003, with qualifiers), control reference (0020) | the same interchange again, in any file |

- **Partners are told apart**: two partners may send the same bytes. A message whose partner is
  not known yet counts as one more partner, so two such copies are still one original.
- **Values are compared exactly, as written**: `PO-1` and `po-1` are two references; the hash is
  read in either case. Keys are JSON arrays, so that no value can pass for a separator.
- **Claims are all or nothing**: an original claims all its keys; a duplicate claims none, so that
  the other interchanges of a duplicate file stay free for their own originals. A message that
  claims again (an intake retried, or its interchanges claimed once its file is read) is not its
  own duplicate.

In the pipeline, the intake checks the content key when a file arrives, and the worker claims the
interchange keys of an inbound file once it has validated it (migration 0031, #556): a file that
fails its checks is not an original, so that the partner can send it again, corrected.

## Stores

`DuplicateStore.claim` must be atomic, so that two copies received at the same moment cannot both
be originals. `MemoryDuplicateStore` is, for tests and for a service running without a database
yet. In PostgreSQL, the partial unique indexes of the data model (draft PR #237:
`api.messages`, `api.interchanges`) and one transaction give the same guarantee; the store that
uses them comes with the api's intake.

`pnpm --filter @libredi/duplicates test` checks the keys (what they tell apart, case, separators),
each verdict, the claims of a retried intake and of a file read later, and a fast-check property:
whatever arrives at the same moment, each key has one original, an original owns all its keys, and
a duplicate repeats an original and owns none.
