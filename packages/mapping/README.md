# @libredi/mapping

Runs the mappings of [`contracts/mapping`](../../contracts/mapping/README.md): it turns one input
document into one output document, following the evaluation rules of that page. Mappings may be
drafted by an AI assistant and run in a hosted service for many customers, so the runner is a
sandbox ([ADR 6](../../docs/adr/0006-declarative-mappings-with-jsonata.md)): no function that runs
text as code or reads the clock, and limits on time, recursion depth, sequence length and memory.

It has two layers, and the digest of a document, so that the browser preview runs exactly what the
translator runs ([ADR 10](../../docs/adr/0010-service-boundaries-and-communication.md)):

| Import | Runs in | What it does |
| --- | --- | --- |
| `@libredi/mapping` | Anywhere: no Node.js API | `compileMapping` parses the expressions once and maps documents; `diffJson` compares an output with a fixture; `lintMapping` reads a mapping for [mistakes](../../docs/mapping-reference.md#what-the-lint-finds); `unreadBy` lists what it does not read of a document |
| `@libredi/mapping/digest` | Node.js | `documentSha256`, the SHA-256 the api gives a mapping version by, whatever the order of its fields |
| `@libredi/mapping/pool` | Node.js | `createMappingPool` runs the same code in worker threads, or child processes, that it can terminate, with a heap limit |

```ts
import { compileMapping } from "@libredi/mapping";
import { createMappingPool } from "@libredi/mapping/pool";

const output = await compileMapping(mapping).run(input); // the browser preview

const pool = createMappingPool({ size: 4, limits: { timeoutMs: 500 }, memoryMb: 128 });
const same = await pool.run(mapping, input); // the translator
await pool.close();
```

Both throw a `MappingError`, and nothing partial is kept. It has a `code`, a `message` made to be
acted on, the output `field` being computed (such as `lines[2].unit`) and the `position` in its
expression; and, when they are known, the `limit` that was reached, the `reason` an expression
failed, the `expression` itself, the part of it that `reads` the value at fault, and the value
`found`, 32 characters of it at most ([ADR 14](../../docs/adr/0014-what-errors-logs-and-alerts-quote.md)).
[Errors of a mapping](../../docs/validation-errors.md#errors-of-a-mapping) lists the codes and the
reasons, which are stable. `libredi test <mapping>` runs the fixtures of a mapping with the pool
([CLI](../cli/README.md#libredi-test)).

## What a mapping cannot do

A mapping is code that an operator or an assistant supplies. Whatever it says, a run ends, and
reaches nothing but its input and its lookup tables.

### What a run may cost

Each limit has a name, a setting of `limits` that can lower or raise it. The error names it, in its
`limit` and at the end of its message: `A list may have at most 1000000 items (limit maxSequence)`.

| Limit | Default | What it bounds | Code |
| --- | --- | --- | --- |
| `timeoutMs` | 1,000 ms | One document, all its fields together. Checked after every step of an evaluation, and at every call of a function. In a pool, the time of a processor: see below | `TIMEOUT` |
| `maxDepth` | 500 | Nested evaluations: about 100 levels of a recursive function | `TOO_DEEP` |
| `maxSequence` | 1,000,000 | The items of a list, ranges `[1..n]` included | `TOO_LONG` |
| `maxPadLength` | 100,000 | The characters that `$pad` adds | `TOO_LONG` |
| `maxPictureLength` | 1,000 | The picture of a date or of a number, which JSONata reads in quadratic time | `TOO_LONG` |
| `maxStringLength` | 1,000,000 | A string, checked before `$join`, `$replace` and `$string` build it, and after every step | `TOO_LONG` |
| `maxValueSize` | 20,000,000 | A list or an object that an expression builds, in characters of JSON | `TOO_LONG` |
| `maxNesting` | 100 | Lists and objects one inside the other, in such a value, in the output and in `fields` | `TOO_DEEP` |
| `maxOutputSize` | 10,000,000 | The output, in characters of JSON, counted field by field before it is serialized | `TOO_LONG` |
| `maxFields` | 2,000 | The fields of a mapping, at every depth | `TOO_LONG` |
| `maxExpressionLength` | 1,000 | One expression, in characters, as the [contract](../../contracts/mapping/mapping.schema.json) says | `TOO_LONG` |
| `maxMappingLength` | 500,000 | All the expressions of a mapping together | `TOO_LONG` |
| `memoryMb` (pool) | 128 MiB | The heap of a worker | `OUT_OF_MEMORY` |
| `residentMb` (pool of processes, on Linux) | `memoryMb` + 160 MiB | The whole memory of a worker process, heap or not | `OUT_OF_MEMORY` |

The last three of `limits` are checked before anything is parsed: the api compiles a mapping it is
given in a process beside its own, one at a time.

What an expression reads counts as what it builds: a text of more than `maxStringLength` in the
input fails the field that reads it, even to copy it. `maxValueSize` is twice the largest input the
translator takes, so that the lines of any document can be sorted, filtered or added to others.

`maxValueSize` and `maxOutputSize` count a part shared in memory each time it appears. An expression
builds in a few steps a value that is small in memory and endless to read, `{"l": $a, "r": $a}`
forty times over, and JSONata reads a value whole, in one step that no clock interrupts, whenever it
compares it, writes it as text or looks for a name in it. Refusing to build it bounds all those
steps at once. For the same reason, `$distinct`, `$spread` and `$sort` without a comparison are the
runner's own, with the same results in one pass over the list: those of JSONata compare or copy
everything kept so far for each item, or wait for a promise at each comparison.

**A document that fails leaves nothing running.** JSONata evaluates the members of an object side by
side; when one fails, the others stop at their next step, and a worker says it is free only once
nothing of the document is left. The next document, which may be another partner's, has its
whole time.

### What holds where

| | In the browser or in `compileMapping` | In a pool of threads | In a pool of processes |
| --- | --- | --- | --- |
| Time | Every step but one: a regular expression that backtracks (`/(a+)+$/`) never comes back | All: a worker that has not answered 100 ms (`graceMs`) after the limit is ended | The same |
| Memory | Each value, through the sizes above, but not their sum: a list of 100,000 lists of 10,000 items fills the memory before its time is over | The heap of the thread; but running out of it can end the whole process, pool included | The heap of the process, and all it holds outside it: ends that process alone |
| What an expression can reach | Its input and its lookup tables, by the rules of JSONata and of the compiler | The same, and no environment variable | The same, and what Node.js refuses the process: see below |

- **The caller must use a pool for anything that is not a preview**, and processes for a mapping it
  does not trust: the translator and the api do. Threads stay the default for `libredi test`.
- **The caller bounds what it gives**: the size of the input, and how many documents wait
  (`maxQueue`: one more is refused at once with `BUSY`; there is no limit by default).

**The memory of a thread is not a promise.** V8 enforces it as the heap grows, and one allocation
larger than what is left of it plus 16 MiB makes V8 abort the process, not just the thread. The
limits above leave no known way for an expression to ask for so much at once, but ordinary growth
can get there ([#233](https://github.com/imapanda/libredi/issues/233)). `isolation: "process"`
closes the gap: each worker is a child process with its own `--max-old-space-size`. What lives
outside the heap (the text that a built-in function encodes, the stack of a regular expression, the
nesting of a JSON file) is bounded too: the pool looks at the resident memory of a worker every 25
ms while it has a document, and stops it past `residentMb`; and the kernel, if the container runs
out of memory first, stops a worker rather than the service. When a worker reaches a limit of memory
after other documents, or ends by itself, its document may not be the cause: it runs again, once, in
a new worker. It costs memory: about 100 MiB of resident memory per process against about 55 MiB per
thread once a worker has mapped a few hundred orders of 80 lines, and 0 to 13 % of the throughput
(see [the translator](../../docs/translator.md#workers-in-processes)).

**The time is the processor's.** `TIMEOUT` is for good: its caller does not send the document again.
So a worker, and the pool of processes that watches it from outside (on Linux), count what a
processor spent on the document once its time on the clock is over: a machine with too much to do
fails no document for being slow. One that has not had its time after `longestMs` (10 times
`timeoutMs`) fails with `WORKER_FAILED`, to be sent again. In the browser, and in a pool of threads,
the clock decides.

**A file stays a file.** `runJson(mappingSource(mapping), bytes)` is `run` for a document that is
JSON in UTF-8: the worker reads it and writes the output, within the limits, and the process of the
pool holds bytes only. Use it for a file that comes from outside: eight megabytes of brackets are a
gigabyte of lists once read.

### What an expression can reach

- **No function that reads the clock, draws at random or runs text as code**: `$eval`, `$now`,
  `$millis`, `$random` and `$shuffle` are refused (`UNAVAILABLE_FUNCTION`) when the mapping is
  compiled, wherever the expression reads them without having bound them itself, even in a branch
  never taken. They are also replaced by functions that throw when reached.
- **No property an object inherits**, such as `constructor`: JSONata looks up own properties only.
- **Nothing in the process, were it to get out of JSONata.** A worker process has no environment but
  its limits, and runs under the [permission model](https://nodejs.org/api/permissions.html) of
  Node.js: it reads no file but its own code, writes none, and starts no process, thread or native
  addon; it opens no connection (from Node.js 25: the repository runs 26); and it runs no text as
  code (`--disallow-code-generation-from-strings`). What would signal another process of the same
  user is taken from it before its first document. What is left is what Node.js says of the machine,
  such as its name.

### The life of a worker

A worker starts when a document needs one, in a few tens of milliseconds; one that has not loaded
its code after `startMs` (30 s) is given up and its document fails with `WORKER_FAILED`. The time of
a document counts from the moment its worker has loaded. A worker that is stopped keeps its place in
the pool until it has exited, so that there are never more than `size`, and `close()` waits for all.
A worker that has had nothing to do for `idleMs` is stopped (30 s for processes, never for threads,
0 keeps them). A service bundled with esbuild gives the location of its bundled `worker-process.ts`
as `processUrl`, or that of `worker.ts` as `workerUrl`. `heapUsed()` asks each worker for its heap.

### What is refused before a run

An expression that does not parse is `INVALID_EXPRESSION`. What the runner is given is checked too,
so that a mistake of the caller gets a message rather than a `TypeError`:

- a mapping that is not shaped as [`contracts/mapping`](../../contracts/mapping/README.md) says
  (no `fields`, a field with both an expression and fields, an expression that is not text, a lookup
  table of something else than strings) is `INVALID_MAPPING`, naming the field. The check covers
  what the runner relies on; validate a mapping against its schema first, as `libredi test` does;
- an input that is not JSON data (a cycle, a `Date`, a `Map`, a big integer, `NaN`, a function, a
  hole in an array) is refused by the pool with `INVALID_INPUT`, before it reaches a worker: a
  worker receives its input by structured clone, which would accept them, while the browser
  preview, which reads JSON, never sees them.

## Choices

- **Expressions are compiled once** per mapping and per worker (each worker keeps its last 32
  mappings, of 2,000 expressions together at most: one weighs about 20 KB), then evaluated with the
  input, `$root`, `$lookups` and `$index` as bindings.
- **Two forms of JSONata are evaluated by the runner** (`rewrite.ts`), which replaces them in the
  syntax tree. `lines[number = $n]` and `packages[$n in contents.number]` compare directly, and find
  the items in an index from the second search of a list on: JSONata evaluates the predicate for each
  item, so that the despatch advice of the examples took 48 s of processor time for 4,000 lines
  without packages, and takes 0.3. `lines{code: amount}` evaluates the values of the groups one after
  the other: JSONata does it side by side and counts them as a recursion. What they give is compared
  with JSONata on random documents, and differs in two cases, where JSONata writes an item into an
  empty list of the document, or loses the properties after the first
  (`lines#$i{"a": x, "b": y}` on one line). Any other predicate or path is JSONata's.
- **The functions that Libredi adds** to JSONata's (`library.ts`) are those of the
  [contract](../../contracts/mapping/README.md#functions-of-libredi): the tests compare them with the
  reference evaluator, which has its own, on random values.
- **The lint says nothing of what it does not know** (`lint.ts`, `shape.ts`). It follows the paths of
  an expression on the canonical schema, on the form of the names of EDIFACT, or on the names of the
  fixtures; past a wildcard, a transform or a function that gives anything, it stops.
- **An error is explained where it is caught**, from the text of the expression. JSONata gives the
  position of the outermost call with the name of the innermost one, and quotes the value whole: the
  runner keeps the last step that ended, which tells which call was being made, and writes the
  message itself (`explain.ts`).
- **The lookup tables are copied and frozen** when a mapping is compiled (#539): the transform
  operator, with `$clone` bound to a function that gives its argument, would otherwise change
  them in place for the documents that follow. A write to them fails the document; the caller's
  object is neither changed nor frozen.
- **The items of a `forEach` are mapped one after the other**, so that the error reported is always
  that of the first failing item. The reference evaluator maps them side by side; the output is the
  same.
- **The pool reads a mapping when first given** and keeps it as JSON for its workers: changing the
  object afterwards changes nothing.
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

The cost grows with the number of fields evaluated: about 2 microseconds per field and item. The
checks after each step are about 5 % of it, and weighing the lists and objects that expressions
build up to 6 % more, in a mapping that builds many (an outbound INVOIC); nothing in the two
examples. The pool costs about 10 % over the main thread (copying the input and the output between
threads) and scales with the workers. Against the
objective of ADR 10, about 500 typical orders per second per core end to end, mapping alone takes
all of a core for an order of 80 lines and about a third of it for 20 lines; parsing is measured in
the [EDIFACT benchmark](../edifact/README.md#benchmark).

## Tests

`pnpm --filter @libredi/mapping test` runs the equivalence tests above, each rule of the evaluation,
and each limit, in the evaluator and in both kinds of pool: values that share their parts, a runaway
recursion, a backtracking regular expression stopped by ending its worker while the next document
goes on, a document that fails while another of its branches never ends, a worker over its heap. The
functions and the forms that the runner replaces are compared with those of JSONata on random values,
and a worker process that tries the file system, another process, the network and the environment is
refused each.
