# Performance

What Libredi promises about speed and memory, how each promise is measured, and which of them the
CI enforces. The promises are the initial objectives of
[ADR 10](adr/0010-service-boundaries-and-communication.md), section 7; they are objectives "to be
confirmed by measurement", and this page is where the measurement lives
([#183](https://github.com/imapanda/libredi/issues/183),
[#54](https://github.com/imapanda/libredi/issues/54)). The rewrite triggers of the `translator`
are in [ADR 4](adr/0004-language-per-service.md) and were checked in
[ADR 11](adr/0011-translator-language-checkpoint.md).

## Objectives

| Objective | Target | How it is measured | Threshold in the CI |
| --- | --- | --- | --- |
| Translator throughput | At least 500 typical orders per second per core | CPU of one order, each on its own, from `bench/per-message.ts` (reading and validating) plus the throughput of `packages/mapping/bench` (the mapping, 90 % of the cost); a typical order has 20 lines, a large one 80 | **Enforced for the engine:** no fall of more than 20 % in the throughput of the tokenizer, splitter, parser, validator, validator with a registry and serializer against `main` (the gate below). **Not yet for the mapping:** the same 20 % against `main` on `packages/mapping/bench`, to be added to the gate when the `translator` calls the runner |
| End-to-end latency | 95 % of messages delivered within 5 s of receipt at nominal load | Time between the arrival of a file in the archive and its delivery, from the timestamps of the message lifecycle, in the load test before milestone 3 (PostgreSQL and pgmq) and then in the nightly run of the Compose stack | **Not measurable yet**, there is no pipeline to time. When it exists: the load test fails above 5 s at the 95th percentile, and `scripts/smoke-compose.sh` fails when one message takes more than 5 s |
| Memory per idle replica | 150 MiB for a TypeScript service, 50 MiB for a Go service | Resident memory of the container, read with `docker stats --no-stream` 30 s after it reports healthy, in `scripts/smoke-image.sh` | **Not yet enforced:** the smoke test checks health, user and shutdown, not memory. When added: fail above 150 MiB (TypeScript) or 50 MiB (Go) |
| Cost per 1,000 messages | Tracked for the hosted offer | Cost of the machines of a load test, divided by the messages it handled (a figure of the load test, in the report of the milestone) | None: it is a figure to follow, not a limit |
| Memory on large interchanges | Bounded, whatever the size of the file (ADR 4) | Heap and buffers while parsing an interchange of 10 MB and of 100 MB: `bench/run.ts`, and `bench/gate.ts` for the exact bound | **Enforced:** the bytes the parser needs for one message (`parse.workingBytes`) and the memory of the whole tree (`parseInterchanges.retainedBytes`) may not grow by more than 25 % against `main` |

The ADR 4 triggers (95th percentile CPU above about 20 ms per message, more than 8 to 10 cores,
unbounded memory) are limits of a different kind: they are checked at the checkpoints, the first of
which is [ADR 11](adr/0011-translator-language-checkpoint.md), with `bench/per-message.ts`.

## What the engine does today

Figures of the generated file of the benchmark (1,087 orders of 80 lines, 9.25 MB), Node.js 26.12.1,
AMD EPYC 9R45, one core, a quiet moment of a shared machine. They are the reference, not the limit:
the limit is the comparison with `main`. The detailed tables are in the
[README of the package](../packages/edifact/README.md#benchmark).

| Metric of the gate | Result |
| --- | --- |
| `tokenizer.mbps` | 415 MB/s |
| `split.mbps`, `split.msgps` | 170 MB/s, 19,800 messages/s |
| `parse.mbps`, `parse.msgps` | 131 MB/s, 15,500 messages/s |
| `validate.mbps`, `validate.msgps` | 126 MB/s, 14,800 messages/s |
| `validateRegistry.mbps`, `validateRegistry.msgps` | 43 MB/s, 5,050 messages/s |
| `serializeData.mbps`, `serializeData.msgps` | 68 MB/s, 8,000 messages/s |
| `parse.workingBytes` | 40 KiB (the arrays of one message) |
| `parseInterchanges.retainedBytes` | 32.7 MiB for 9.25 MB (3.7 times the input) |

## The gate

`performance` in [`ci.yml`](../.github/workflows/ci.yml) runs on every pull request that touches
the engine (`packages/edifact`, the workflow, the lockfile, `scripts/bench-gate.sh`). It checks out
the pull request and its base, and `scripts/bench-gate.sh` measures both with the harness of the
pull request, `packages/edifact/bench/gate.ts`, and compares them with `bench/compare.ts`. The table
is written to the summary of the run, the numbers are kept as the artifact `engine-benchmark` for
30 days, and the job is one of those that `CI result` waits for.

**How the noise of a shared runner is handled.** A runner is a virtual machine that other jobs
share: the same code can be 30 % faster or slower from one run to the next. So the pull request is
not compared with numbers taken on another day:

- **Same job, same machine.** The base and the pull request are measured one after the other, five
  times each, alternating who goes first, so that a machine that slows down during the job slows
  both. Each measure is a fresh process (the JIT and the heap start the same) that warms up with 12
  runs, then times 11 and keeps the median.
- **Medians of the five.** A metric is the median of the five processes of each side.
- **Two conditions to fail.** A metric regresses when its median is worse than the base's median
  by more than the threshold, **and** even the best run of the pull request is worse than the base's
  median by half the threshold. One bad stretch of the machine does not fail a pull request; a
  change that is slow in every run does.
- **Noise is shown, not hidden.** The table gives the spread (largest over smallest) of the runs of
  each side. A metric whose spread is above 30 % and which did not regress is marked "noisy" and is
  not judged; it is there to be looked at.
- **Thresholds: 20 % for a throughput, 25 % for memory.** On a quiet machine the spread of the
  runs is below 5 % (1.5 % typical), so 20 % leaves room for a shared runner of four times that
  noise; memory is exact (the same number every time), so 25 % is a real growth. The first runs of
  the CI show the spread of the runners: if it stays small, the thresholds can be tightened by
  changing `DEFAULTS` in `bench/compare.ts`, with this page.
- **The gate shows that it can fail.** After the comparison, the job measures the pull request once
  more with `--slowdown=2`, which makes every timed call twice as long, and checks that the
  comparison fails (`--expect-fail`). A job that is green has therefore also proved, on that
  machine, that a slowdown would have been red. `bench/compare.test.ts` tests the rules, and the
  harness; a slowdown put into the validator (a loop over the bytes) made the gate fail by 24 % in the
  development of this page.

**When the API changes.** The harness is the pull request's and measures the base with it. A metric
needs the exports it calls (`Tokenizer`, `validate`...); an engine that lacks one is measured on
what it has, and the metric is marked "new" or "only in the base" and not judged. A pull request that
renames an API the harness uses updates `bench/gate.ts` in the same change, and its first comparison
lacks the metrics that changed.

**What it does not do.** A series of changes that each slow the engine by 19 % is never seen, since
each is compared with the one before it. The reference figures above, and the README of the package,
are checked by hand at each release; a history of the figures of `main` (an artifact of the
`push` run) would catch the drift and can be added if it happens. It measures on x64, where ADR 4
asks for ARM64 as well: the same harness runs on an ARM64 machine, but no such runner is used yet. It
measures the engine and not the services.

**When it fails.** Read the table: a metric that regressed in both its median and its best run is
real. Run the same comparison on your machine, with the base in another worktree:

```bash
git worktree add ../libredi-base origin/main
scripts/bench-gate.sh ../libredi-base . /tmp/bench 5
```

If the spread is large (a busy machine), run again. If the slowdown is wanted, say why in the pull
request: the gate is a check, and a reviewer can accept a cost that buys something (the validator
with a registry costs about 130 µs per order on top of parsing, for the structure and every value).

## Fuzzing

`packages/edifact/src/fuzz.test.ts` is property-based fuzzing of the whole engine, with
[fast-check](https://fast-check.dev). The inputs are the 41 samples of the corpus, cut, bent, joined,
duplicated, swapped and edited byte by byte, and bytes that are nothing like EDIFACT. Each property
is a promise that holds for every input:

- the tokenizer gives the same tokens and the same error whatever the size of its batches, and
  its tokens are in order and inside the file;
- the splitter, the parser and the stream stop on the same bytes and find the same messages;
- a parsed tree written as data is read back as the same segments, elements and values, or the
  serializer refuses it with its documented error;
- the validator never throws, says the same twice, keeps its counts (`errorCount + warningCount`
  is `issueCount`; the summary adds up to the report), and lists its issues in file order;
- limiting the number of issues kept limits the list and nothing else;
- a registry adds issues to those of the file and its envelopes and takes none away;
- every interchange is answered by a CONTRL that is itself valid and says what the validation said.

Fuzzing found a defect on its first run: a CONTRL repeated a character of the interchange it
answered (a control character in a party identifier) that its character set does not allow, so the
answer was not valid itself. It is fixed and has a test of its own.

**In the tests**, each property runs 300 times with a fixed seed, about a second in all, so
`pnpm verify` keeps every property true. **In the CI**, the `fuzz` job runs each property 20,000
times (about a minute) on every pull request that touches the engine. The seed is fixed too, so that
a failure is never a matter of luck and a pull request is never blocked by a bug it did not bring;
look for new bugs by changing it. A failure prints the seed and the shrunk counterexample:

```bash
# Repeat a failure, or look elsewhere with another seed and more runs.
LIBREDI_FUZZ_SEED=20261029 LIBREDI_FUZZ_RUNS=20000 pnpm --filter @libredi/edifact exec vitest run src/fuzz.test.ts
```

The `CI` workflow can be started by hand (Actions, Run workflow) with `fuzz-seed` and `fuzz-runs` to
fuzz further without changing the repository. The time is bounded by the number of runs and by the
timeout of the job (15 minutes), never by chance.

## Running things

| To | Run |
| --- | --- |
| See the tables of the engine | `pnpm --filter @libredi/edifact bench` |
| See the mapping runner's throughput | `pnpm --filter @libredi/mapping bench` |
| Get the CPU per order, with the 95th percentile | `node --expose-gc bench/per-message.ts --lines=80`, in `packages/edifact` |
| Take the numbers the gate takes | `node --expose-gc bench/gate.ts`, in `packages/edifact` |
| Run the gate against `main` | `scripts/bench-gate.sh <base checkout> <checkout> <folder> [rounds]` |
| Fuzz more than the tests do | `LIBREDI_FUZZ_RUNS=100000 pnpm --filter @libredi/edifact exec vitest run src/fuzz.test.ts` |

The benchmarks use invented orders generated from a seed (`bench/generate.ts`) and the hand-written
registries of the test corpus: no partner data and no UN/EDIFACT directory data
([ADR 7](adr/0007-standards-licensing.md)).
