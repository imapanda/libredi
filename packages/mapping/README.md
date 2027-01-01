# @libredi/mapping

Runs the mappings of [`contracts/mapping`](../../contracts/mapping/README.md): it turns one input
document into one output document, following the evaluation rules of that page. Mappings may be
drafted by an AI assistant and run in a hosted service for many customers, so the runner is a
sandbox ([ADR 6](../../docs/adr/0006-declarative-mappings-with-jsonata.md)): no function that runs
text as code or reads the clock, and limits on time, recursion depth, sequence length and memory.

It has two layers, so that the browser preview runs exactly what the translator runs
([ADR 10](../../docs/adr/0010-service-boundaries-and-communication.md)):

| Import | Runs in | What it does |
| --- | --- | --- |
| `@libredi/mapping` | Anywhere: no Node.js API | `compileMapping` parses the expressions once and maps documents; `diffJson` compares an output with a fixture |
| `@libredi/mapping/pool` | Node.js | `createMappingPool` runs the same code in worker threads, or child processes, that it can terminate, with a heap limit |

```ts
import { compileMapping } from "@libredi/mapping";
import { createMappingPool } from "@libredi/mapping/pool";

const output = await compileMapping(mapping).run(input); // the browser preview

const pool = createMappingPool({ size: 4, limits: { timeoutMs: 500 }, memoryMb: 128 });
const same = await pool.run(mapping, input); // the translator
await pool.close();
```

Both throw a `MappingError` with a `code`, a `message`, the output `field` being computed (such as
`lines[2].unit`) and the `position` in the expression when JSONata gives one. Nothing partial is
kept. `libredi test <mapping>` runs the fixtures of a mapping with the pool
([CLI](../cli/README.md#libredi-test)).

## What a mapping cannot do

| Limit | Default | Enforced by | Code |
| --- | --- | --- | --- |
| `$eval`, `$now`, `$millis`, `$random`, `$shuffle` | refused | the compiler, which looks in the syntax tree for those the expression reads where it has not bound them itself (following its scopes: a block after a `:=`, a function for its parameters, a path for `@$` and `#$`), even in a branch never taken; they are also replaced by functions that throw when reached | `UNAVAILABLE_FUNCTION` |
| Time for one document | 1,000 ms (`timeoutMs`) | JSONata, between two steps of an evaluation, and the runner between two fields; the pool terminates a worker that has not answered 100 ms (`graceMs`) after the limit | `TIMEOUT` |
| Recursion depth | 500 nested evaluations (`maxDepth`), about 100 levels of a recursive function. An expression that writes no function cannot recurse: it is bounded by its own syntax tree, and may have 100,000 evaluations under way at once: it may group tens of thousands of rows (`rows{key: value}`), which JSONata starts together, and an expression with a function a few hundred only | JSONata, and the compiler for the syntax tree | `TOO_DEEP` |
| Sequence length | 1,000,000 items (`maxSequence`), ranges `[1..n]` included | JSONata | `TOO_LONG` |
| Padding added by `$pad` | 100,000 characters (`maxPadLength`) | the runner's own `$pad`, the same as JSONata's otherwise | `TOO_LONG` |
| Length of a string | 1,000,000 characters (`maxStringLength`) | a check of the result of every step of an evaluation, and the runner's own `$join`, which checks before it builds | `TOO_LONG` |
| Size of the output | 10,000,000 characters of JSON (`maxOutputSize`), for the whole document | the runner, which counts each field as it is computed, a part shared in memory as many times as it appears, before anything is serialized | `TOO_LONG` |
| Heap of a worker | 128 MiB (`memoryMb`) | `resourceLimits.maxOldGenerationSizeMb` of a thread, `--max-old-space-size` of a process (`isolation`) | `OUT_OF_MEMORY` |

An expression that does not parse is `INVALID_EXPRESSION`, one that fails (`$error`, a number that
is not one, or a function given as a value, such as `$string` without parentheses)
`EXPRESSION_FAILED`, and a worker that stops for another reason `WORKER_FAILED`.

What the runner is given is checked too, so that a mistake of the caller gets a message rather than
a `TypeError`:

- a mapping that is not shaped as [`contracts/mapping`](../../contracts/mapping/README.md) says
  (no `fields`, a field with both an expression and fields, an expression that is not text, a lookup
  table of something else than strings) is `INVALID_MAPPING`, naming the field. The check covers
  what the runner relies on; validate a mapping against its schema first, as `libredi test` does;
- an input that is not JSON data (a cycle, a `Date`, a `Map`, a big integer, `NaN`, a function, a
  hole in an array) is refused by the pool with `INVALID_INPUT`, before it reaches a worker: a
  worker receives its input by structured clone, which would accept them, while the browser
  preview, which reads JSON, never sees them;
- `maxQueue` bounds the documents waiting for a worker: one more is refused at once with `BUSY`.
  The default is no limit; the translator should set one, since each hostile document can hold a
  worker for the time limit plus the grace period.

The time limit of the pure layer is checked between two steps: a single step that never ends, such
as a regular expression that backtracks (`$match(s, /(a+)+$/)`), is stopped only by the pool. Use
the pool for anything that is not a preview.

**Only the pool bounds memory.** `compileMapping` on its own stops a mapping on time, and only
between two steps: a grouping whose every value builds a list of a million items holds gigabytes
before the time limit is read. Run a mapping that you did not write, or a document that you did not
choose, in the pool.

The memory limit is enforced by V8 as the heap grows. One allocation larger than what is left of
the limit plus 16 MiB makes V8 abort the whole process, not just the worker; this is how Node.js
worker threads are built. The ways found for an expression to make such an allocation from a
small input are capped: ranges and sequences by `maxSequence`, `$pad` by `maxPadLength`, a string
that doubles with `&` and `$join` of the same string many times by `maxStringLength`, and an
output whose parts are shared in memory (a tree that reuses its branches, one string repeated
in many items), which is small until it is serialized, by `maxOutputSize`. The guard is
a list of known paths, not a proof: a document of hundreds of megabytes, or a function not yet
found, could still get there. Ordinary growth can get there too: sorting a million items with a
function of comparison aborted the process in two runs out of six
([#233](https://github.com/imapanda/libredi/issues/233)).

`isolation: "process"` closes the gap: each worker is a child process with its own heap limit
(`--max-old-space-size`), so running out of memory ends that process, reported as
`OUT_OF_MEMORY`, and never the one that runs the pool. The process gets no environment variable but
its limits, and talks to the pool over IPC; nothing else changes. It costs memory: about 100 MiB of
resident memory per process against about 55 MiB per thread once a worker has mapped a few hundred
orders of 80 lines (about 77 and 21 MiB after the documents of the benchmark), and 0 to 13 % of the
throughput (see [the translator](../../docs/translator.md#workers-in-processes)). Use it wherever
mappings may be hostile, as in the translator; threads stay the default for `libredi test` and the
tests. A worker starts when a document needs one, and the pool stops one that has had nothing to do
for `idleMs` (30 s for processes, never for threads, 0 keeps them): an idle service holds none, and
the first document after a pause pays the start of a process, a few tens of milliseconds. A
service bundled with esbuild gives the location of its bundled `worker-process.ts` as
`processUrl`, as it gives that of `worker.ts` as `workerUrl`; `heapUsed()` asks each process for
its heap over the same channel.

## Choices

- **Expressions are compiled once** per mapping and per worker (the pool keeps the last 32 mappings
  in each worker), then evaluated with the input, `$root`, `$lookups` and `$index` as bindings.
- **The lookup tables are copied and frozen** when a mapping is compiled (#539): the transform
  operator, with `$clone` bound to a function that gives its argument, would otherwise change
  them in place for the documents that follow. A write to them fails the document; the caller's
  object is neither changed nor frozen.
- **The items of a `forEach` are mapped one after the other**, so that the error reported is always
  that of the first failing item. The reference evaluator maps them side by side; the output is the
  same.
- **The pool reads a mapping when first given** and keeps it as JSON for its workers: changing the
  object afterwards changes nothing.
- **The time of a document is counted from the moment its worker has loaded its code**, so that
  starting a worker does not eat into the limit of the first document.
- **Time zones do not count.** `$toMillis` reads a timestamp without an offset
  (`2030-10-15T08:30:00`) as UTC; JSONata's own reads it in the time zone of the machine, so the
  translator and the browser preview would disagree. The other date functions already work in UTC.
- **A date or a time that does not exist is refused** (#538). With a picture, `$toMillis` writes
  the time back with that picture and fails when that does not give the timestamp again: JSONata
  builds the time from the parts it read and lets them overflow (`20300231` would be 3 March).
  Without a picture, it checks the parts against the calendar and computes the time itself, where
  `Date.parse` moves `2030-02-31` to March in Node.js and gives `NaN` in Firefox.
- **A number that JSON cannot hold** (`NaN`, infinity) fails its field, rather than coming out as
  `null`.
- **A field named `__proto__`** is a field like another (the output is built with
  `Object.fromEntries`). An output can therefore have own properties named `__proto__`,
  `constructor` or `prototype`: code that copies one into another object must define properties
  (`Object.fromEntries`, `Object.defineProperty`, `structuredClone`), never assign them in a loop.

## Equivalence with the reference evaluator

[`reference-evaluator.ts`](../contracts/src/reference-evaluator.ts) in `@libredi/contracts` is the
executable statement of the evaluation rules. The tests check that this runner gives the same
output, property order included, for every fixture of the examples, for one small mapping per rule,
and for 200 random inputs to each example; and that both fail on the same inputs.

## Throughput

`pnpm --filter @libredi/mapping bench` maps the inputs of the two examples, with their lists of
lines made longer, on the main thread and through the pool, whose workers are processes unless
you add `-- --isolation=thread`. The figures below are those of worker threads, measured with
Node.js 26.12.1 on an AMD EPYC 9R45 cloud machine (16 cores, load average under 1), in documents
per second:

| Mapping | Lines | Input | Main thread | Pool of 1 worker | Pool of 4 workers |
| --- | --- | --- | --- | --- | --- |
| order to CSV rows | 3 | 0.7 KB | 12,433 | 9,920 | 38,177 |
| CSV rows to order response | 3 | 1.0 KB | 9,750 | 8,000 | 30,087 |
| order to CSV rows | 20 | 3.2 KB | 1,917 | 1,728 | 6,844 |
| CSV rows to order response | 20 | 6.4 KB | 1,867 | 1,691 | 6,618 |
| order to CSV rows | 80 | 12.0 KB | 483 | 436 | 1,781 |
| CSV rows to order response | 80 | 25.7 KB | 517 | 460 | 1,756 |

The cost grows with the number of fields evaluated: about 2 microseconds per field and item, of
which about 5 % is the check of string lengths. The pool costs about 10 % over the main thread
(copying the input and the output between threads) and scales with the workers. Against the
objective of ADR 10, about 500 typical orders per second per core end to end, mapping alone takes
all of a core for an order of 80 lines and about a third of it for 20 lines; parsing is measured in
the [EDIFACT benchmark](../edifact/README.md#benchmark).

## Tests

`pnpm --filter @libredi/mapping test` runs the equivalence tests above, each rule of the evaluation,
each limit (a runaway recursion stopped by the time limit, a backtracking regular expression stopped
by terminating its worker while the next document goes on, a deep recursion, a long sequence, a
huge padding, a string that doubles, a long join, a worker over its heap), `$eval` and the other
functions refused even when renamed, and the JSON comparison of the fixtures.
