# 11. Translator language checkpoint after two weeks of milestone 1

- Status: accepted
- Date: 2026-10-30

## Context

[ADR 4](0004-language-per-service.md) chose TypeScript for the `translator` and named three
triggers for rewriting its core in Rust or Go: a 95th percentile CPU time above about 20 ms per
typical message, more than about 8 to 10 cores needed, or unbounded memory on large interchanges.
[ADR 10](0010-service-boundaries-and-communication.md) added an objective of at least 500
typical orders per second per core and kept Rust as the candidate if the budget is missed. The
roadmap asks for a checkpoint after two weeks of milestone 1 ([#55](https://github.com/imapanda/libredi/issues/55)).

Two weeks in, the engine of milestone 1 exists: the tokenizer, splitter, parser, serializer,
validator with registries and overrides, CONTRL, and the mapping runner of milestone 2 has landed
early. The `translator` service itself is still a skeleton, and there is no inbound EDIFACT mapping
yet, so the figures below are those of the parts the translator will run, taken separately and
added up. All of them are on generated orders (invented data of the shape measured in
[languages](../research/languages.md): a typical order of 80 lines is 8.3 KiB), never partner data.

Measured on 2026-10-29 and 2026-10-30, Node.js 26.12.1, AMD EPYC 9R45 (16 vCPUs of a shared cloud
machine, quiet), one core, x64. Reproduce with `node --expose-gc bench/per-message.ts --lines=N` in
`packages/edifact`, `node bench/run.ts` in `packages/mapping`, and `node --expose-gc bench/run.ts`
in `packages/edifact`.

## Findings

CPU of one order, each on its own, fastest of seven repeats (the cost of the code without pauses of
the machine), in microseconds; the 95th percentile of 2,000 orders:

| Order | Parse | Validate | Validate with a registry | Map (median, main thread) |
| --- | ---: | ---: | ---: | ---: |
| 3 lines, 0.5 KiB | 21 | 23 | 28 | 80 to 100 |
| 20 lines, 2.2 KiB | 33 | 46 | 168 | 520 |
| 80 lines, 8.3 KiB | 84 | 90 | 216 | 2,000 |

The mapping column is the order to CSV rows mapping of `contracts/mapping/examples`, with the
number of lines of the row; the inbound one costs the same within 30 % (the small documents differ
most).

- **CPU per typical message.** For an order of 80 lines, reading, validating against a registry and
  mapping cost about 2.2 ms; the mapping is 90 % of it. The trigger is 20 ms: the margin is more
  than 9. The 95th percentile of the mapping alone has not been measured (the benchmark of the
  runner gives throughput, so its median is used above). For the rest, the 99th percentile is
  within 15 % of the median for 3 and 80 lines; for 20 lines, validating against a registry has two
  groups of orders, about 73 and about 170 µs, which the generated orders cause and which was not
  investigated further, since it is a tenth of the mapping.
- **Orders per core.** An order of 20 lines (the typical order of the objective) costs about
  0.7 ms in all: about 1,450 orders per second per core, nearly three times the 500 of ADR 10. An
  order of 80 lines costs 2.2 ms: 450 per second per core, 10 % under 500. The worker pool scales
  almost linearly (1,750 documents per second per worker for 20 lines with two workers; 460 for
  80 lines).
- **Cores needed.** 10 cores at 2.2 ms per order make 4,500 orders per second, which is 390
  million a day. No such volume is expected before the objective of 500 per second is met many
  times over.
- **Memory.** The parser holds the arrays of one message at a time: 40 KiB for an order of
  8.3 KiB, 1.4 to 2 MiB of live heap for an interchange of 9 MB and of 92 MB alike, and a budget
  (64 MiB by default) that turns an oversized message into an error. Mappings run in worker threads
  with a heap limit and a time limit, and are terminated when they exceed it. The whole-tree API and
  the validator's summary (`summary: true`) keep a record per message, about 9 times the size of the
  file for small orders; the translator uses neither.

## Decision

- **No trigger is reached; the `translator` stays in TypeScript.** No part of the service is
  rewritten and the narrow interface of `@libredi/edifact` (bytes in, tree out) stays what it was.
  ADR 4 and ADR 10 are unchanged.
- **The mapping is the budget, not the language.** JSONata is 85 to 90 % of the CPU of an order,
  and ADR 6 chose it for its reference implementation in JavaScript: a rewrite of the parser
  would change little. If orders of 80 lines or more must reach 500 per second per core, the work is
  on the expressions and on the compiled mapping (compile once, cache lookups, fewer passes over the
  lines), measured with `packages/mapping/bench`, before any other language is considered.
- **The checkpoint is repeated at milestone 3**, when the `translator` runs the whole path
  (parse, validate, inbound mapping, canonical document, outbound mapping and ERP file) and the pgmq
  load test has run, with these additions to this one:
  - the 95th percentile of the mapping of each document, not its median;
  - the writing of the ERP file ([erp-formats](../../packages/erp-formats)), not measured here;
  - the same figures on ARM64, the hardware ADR 4 asks for, which this one did not use (the CI
    runs x64);
  - real-world-shaped inbound samples, which this checkpoint cannot have: the corpus and the
    generator are invented.
- **The gate keeps the engine honest in the meantime.** The pull requests are compared with `main`
  on the figures above and fail on a fall above the thresholds of
  [Performance](../performance.md), so that a slow change is seen when it is made and not at the
  next checkpoint.

## Consequences

- No rewrite is planned, and none should be started on the strength of the speed of the engine.
- The objective of 500 typical orders per second per core is met for an order of 20 lines and
  missed by 10 % for an order of 80 lines: that is a mapping task, tracked with the performance
  budget and not with the language.
- A checkpoint on a skeleton service is only as good as its stand-ins. This one measures the parts;
  the next must measure the whole, on ARM64 and on 95th percentiles.
