# 11. Translator language checkpoint of milestone 1

- Status: accepted
- Date: 2026-11-30

## Context

[ADR 4](0004-language-per-service.md) chose TypeScript for the `translator` and gave it rewrite
triggers; [languages](../research/languages.md#rewrite-triggers), which ADR 4 relies on, states them
in full, and [ADR 10](0010-service-boundaries-and-communication.md) added an objective:

1. a 95th percentile of CPU above about 20 ms per typical 50 KB message, with validation and
   mapping;
2. more than about 8 to 10 cores needed;
3. memory that cannot be bounded on large interchanges;
4. JSONata above about 70 % of profiles after caching and pooling;
5. objective of ADR 10: at least 500 typical orders per second per core, with Rust the candidate if
   the budget is missed.

The roadmap asks for a checkpoint on milestone 1 ([#55](https://github.com/imapanda/libredi/issues/55)).
It was run later than two weeks in, with more than milestone 1 to measure: the tokenizer, splitter,
parser, serializer, validator with registries and partner overrides, CONTRL, the mapping runner and
the ERP formats are in `main`. The `translator` service itself is still a skeleton and there is no
inbound EDIFACT mapping yet, so the figures are those of the parts it will run, measured separately
and added up. Everything is on generated orders and the two example mappings of
[`contracts/mapping`](../../contracts/mapping/README.md), never on partner data.

**What a typical message is.** The sources disagree: ADR 4 sizes the 600 orders per second on a
**100-line** order (about 10 KB of EDIFACT), the trigger of languages is a **50 KB** message
(480 lines), and the benchmark of the engine uses 80 lines (8.3 KiB). This ADR reports 20, 80, 100
and 480 lines and uses the 100-line order for the objective of orders per second and the 50 KB one
for the 20 ms trigger, as their sources do.

### Measurements

Measured on 2026-11-30, Node.js 26.12.1, AMD EPYC 9R45 (16 vCPUs of a shared cloud machine, quiet
during the runs), x64, one core. The engine part is `bench/per-message.ts` in `packages/edifact`
(each order on its own, fastest of seven repeats, the 95th percentile of 1,000 orders, read and
validated against a registry, which includes the parse); the mapping part is the order to CSV rows
mapping of the examples, one document at a time on the main thread, the 95th percentile of the runs
of 3 s (`packages/mapping/bench/run.ts` gives the throughput; the percentile is taken with the same
code). Microseconds, except where milliseconds are said.

| Order | Read and validate (p95) | Map (p95) | Total | Orders per second per core | Share of the mapping |
| --- | ---: | ---: | ---: | ---: | ---: |
| 20 lines, 2.2 KiB | 72 | 630 | 0.70 ms | 1,430 | 90 % |
| 80 lines, 8.3 KiB | 212 | 2,260 | 2.47 ms | 405 | 91 % |
| 100 lines, 10.4 KiB | 250 | 2,650 | 2.90 ms | 345 | 91 % |
| 480 lines, 49.5 KiB | 1,140 | 12,990 | 14.1 ms | 71 | 92 % |

- The 95th percentile is close to the median for the mapping (within 5 % for 80 lines and more,
  within 17 % for 20) and for reading and validating (within 5 %). The inbound mapping of the
  examples (CSV rows to order response) costs the same within 10 %.
- The mapping is the one of the examples: not tuned, and with few lookups. A real partner mapping
  may cost more. The JSON the mapping reads is larger than the EDIFACT it comes from (72 KB for the
  480-line order).
- **Cores.** The trigger is 8 to 10 cores: at 2.9 ms per 100-line order that is 2,800 to 3,450 orders
  per second (240 to 300 million a day); at 14.1 ms per 50 KB message, 570 to 710 per second (49 to
  61 million a day). No document states a target volume; the objective of 500 orders per second
  needs 1.5 cores for 100-line orders.
- **Memory.** The parser holds the arrays of one message: 40 KiB for an order of 8.3 KiB, and 1.4 to
  2 MiB of live heap for an interchange of 9 MB and of 92 MB alike, under a budget (64 MiB by
  default) that turns an oversized message into an error. Mappings run in worker threads with a
  heap limit and a time limit. The whole tree and the validator's summary keep a record per message
  (about 7 to 9 times the size of the file for small orders), and the translator uses neither.
- The worker pool scales with the workers: 1,760 and 1,690 documents per second per worker for 20
  lines, 443 and 458 for 80 lines, with two workers.

## Decision

- **Triggers 1, 2 and 3 are not reached; trigger 4 is, and the objective of ADR 10 is missed for the
  100-line order.** A message of 50 KB costs 14.1 ms at the 95th percentile against 20 ms: no
  trigger, but a margin of 1.4 on mappings that are not tuned. The objective of 500 orders per
  second needs 1.5 cores, far from 8 to 10. Memory is bounded. JSONata is 90 to 92 % of the CPU,
  above the 70 % of the trigger. An order of 100 lines runs at 345 per second per core, 31 % under
  the 500 of ADR 10; an order of 20 lines at 1,430, nearly three times over. The 600 of ADR 4 came
  from a mapping of 1.36 ms on Node.js 24 in a throwaway benchmark; the mapping of the examples
  takes 2.5 ms.
- **The `translator` is not rewritten now, and ADR 4 and ADR 10 are unchanged.** Trigger 4 says where
  the time goes: in the mapping engine, not in the parser, the validator or the language of the
  service. Rewriting the translator in another language would save at most the other 8 to 10 % of
  an order, and the console must preview a mapping exactly as the server runs it
  ([ADR 6](0006-declarative-mappings-with-jsonata.md)), which only the JavaScript reference engine
  guarantees. What the trigger asks is whether the mapping engine is fast enough, and the answer is
  not yet, for the 100-line order.
- **The work is on the mapping, in this order.** First profile and speed up the mapping runner and
  the way the examples are written (compile once is done; what remains is in the expressions and the
  runner, and has not been profiled), with `packages/mapping/bench`, up to 500 orders of 100 lines per
  second per core at the 95th percentile. A tracking issue is to be opened for it. Only if that
  fails, a spike of a second JSONata engine (a Go port or a Rust core as WebAssembly, the
  options named in languages) behind the interface of `@libredi/mapping`, accepted only if it passes
  the whole mapping test suite and the fixtures of the mappings against the reference engine.
- **The checkpoint is repeated at milestone 3**, when the `translator` runs the whole path (parse,
  validate, inbound mapping, canonical document, outbound mapping and ERP file) and the pgmq load
  test has run, with these additions to this one: the writing of the ERP file
  ([erp-formats](../../packages/erp-formats), not measured here), the same figures on ARM64 (the
  hardware ADR 4 asks for, which this checkpoint did not use and the CI does not either), mappings of
  real partners' shape, and the result of the work above. It then decides the second JSONata engine.
- **The gate keeps the engine honest in the meantime.** Pull requests are compared with `main` on the
  engine's figures and fail on a fall above the thresholds of [Performance](../performance.md). The
  mapping runner is not in that gate yet; it joins it when the `translator` calls it.

## Consequences

- No rewrite is planned, and none should be started on the strength of the speed of the engine: it
  is not where the time goes.
- The objective of 500 typical orders per second per core is **not confirmed** for the 100-line
  order. [Performance](../performance.md) says so, and the work on the mapping is what changes it.
- Anyone who reads "no rewrite" as "all clear" is wrong: one trigger is reached and one objective is
  missed. What ADR 11 records is the reason for not acting on them yet, and the condition for acting.
- A checkpoint on a skeleton service is only as good as its stand-ins. This one measures the parts
  on one architecture with example mappings; the next must measure the whole, on ARM64, with the
  mappings of real partners.
