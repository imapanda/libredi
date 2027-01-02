import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { compare, DEFAULTS, type Metric, markdown, type Result } from "./compare.ts";

const throughput = (value: number): Metric => ({ value, unit: "MB/s", better: "higher" });
const memory = (value: number): Metric => ({ value, unit: "bytes", better: "lower" });

/** Runs of one side: one result for each value of the metric, others held at 100. */
const runs = (name: string, metric: (value: number) => Metric, values: number[]): Result[] =>
  values.map((value) => ({ metrics: { [name]: metric(value), steady: throughput(100) } }));

const status = (base: Result[], pr: Result[], name: string) =>
  compare(base, pr).rows.find((row) => row.name === name)?.status;

describe("a throughput", () => {
  const base = runs("parse", throughput, [100, 101, 99, 100, 100]);

  it("that is the same, or a little lower, passes", () => {
    expect(compare(base, base).failed).toBe(false);
    expect(status(base, runs("parse", throughput, [95, 96, 94, 95, 95]), "parse")).toBe("ok");
    expect(status(base, runs("parse", throughput, [81, 82, 80.5, 81, 81]), "parse")).toBe("ok");
  });

  it("that falls by more than the threshold, in every run, fails", () => {
    const slow = runs("parse", throughput, [79, 78, 79.5, 79, 78]);
    expect(status(base, slow, "parse")).toBe("regression");
    expect(compare(base, slow).failed).toBe(true);
    // Only that metric: the others stay as they were.
    expect(status(base, slow, "steady")).toBe("ok");
  });

  it("that falls in one run only, because the machine was busy, does not fail", () => {
    for (const values of [
      [50, 100, 101, 99, 100],
      [70, 70, 70, 95, 96],
    ]) {
      const pr = runs("parse", throughput, values);
      // The spread of its runs is flagged, and the gate does not fail on a moment of the machine.
      expect(status(base, pr, "parse")).toBe("noisy");
      expect(compare(base, pr).failed).toBe(false);
    }
    // A median under the limit with a best run that is not, is not a consistent fall either.
    expect(status(base, runs("parse", throughput, [78, 79, 78, 95, 78]), "parse")).toBe("ok");
  });

  it("that falls by exactly the threshold passes: it has to be more", () => {
    expect(status(base, runs("parse", throughput, [80, 80, 80]), "parse")).toBe("ok");
    expect(status(base, runs("parse", throughput, [79.9, 79.9, 79.9]), "parse")).toBe("regression");
  });

  it("whose runs are not all as low as the median needs its best run to fall by half the threshold", () => {
    // The median fell by 30 % and the best run by 15 %: that is a fall in every run.
    expect(status(base, runs("parse", throughput, [70, 70, 70, 85, 85]), "parse")).toBe(
      "regression",
    );
    // The best run fell by 5 %: the median is the machine's bad moment.
    const busy = runs("parse", throughput, [70, 70, 70, 95, 95]);
    expect(status(base, busy, "parse")).toBe("noisy");
    expect(compare(base, busy).failed).toBe(false);
  });

  it("that rises is better, and a metric nobody had before or any more is not judged", () => {
    expect(status(base, runs("parse", throughput, [120, 121, 119]), "parse")).toBe("better");
    const added = compare(base, [
      { metrics: { parse: throughput(100), steady: throughput(100), extra: throughput(1) } },
    ]);
    expect(added.rows.find((row) => row.name === "extra")?.status).toBe("only-pr");
    const removed = compare([{ metrics: { gone: throughput(1), parse: throughput(100) } }], base);
    expect(removed.rows.find((row) => row.name === "gone")?.status).toBe("only-base");
    // A metric that is new is not judged; one that is gone fails (see below), unless it is allowed.
    expect(added.failed).toBe(false);
    expect(removed.failed).toBe(true);
    expect(
      compare([{ metrics: { gone: throughput(1), parse: throughput(100) } }], base, {
        ...DEFAULTS,
        allowMissing: true,
      }).failed,
    ).toBe(false);
  });

  it("measured by a machine that is too noisy is flagged and not judged", () => {
    const noisy = runs("parse", throughput, [100, 150, 100, 140, 100]);
    expect(status(noisy, noisy, "parse")).toBe("noisy");
    expect(compare(noisy, noisy).failed).toBe(false);
    // ... unless it falls in every run all the same: noise does not excuse that.
    expect(status(noisy, runs("parse", throughput, [60, 70, 65, 62, 66]), "parse")).toBe(
      "regression",
    );
  });

  it("honours the thresholds it is given", () => {
    const a = runs("parse", throughput, [100, 100, 100]);
    const b = runs("parse", throughput, [88, 88, 88]);
    expect(compare(a, b).failed).toBe(false);
    expect(compare(a, b, { ...DEFAULTS, maxSlowdown: 0.1 }).failed).toBe(true);
  });
});

describe("a pull request that lacks what the base has", () => {
  const both = (names: string[]): Result => ({
    metrics: Object.fromEntries(names.map((name) => [name, throughput(100)])),
  });
  const base = both(["a", "b", "c", "d"]);

  it("fails: the gate would otherwise be disarmed by an engine that lost an API", () => {
    const verdict = compare([base], [both(["a", "b", "c"])]);
    expect(verdict.failed).toBe(true);
    expect(verdict.reasons.join(" ")).toContain("The pull request lacks metrics of the base (d)");
    expect(verdict.rows.find((row) => row.name === "d")?.status).toBe("only-base");
  });

  it("passes when it is said to be wanted, and when the pull request only adds metrics", () => {
    expect(
      compare([base], [both(["a", "b", "c"])], { ...DEFAULTS, allowMissing: true }).failed,
    ).toBe(false);
    expect(compare([base], [both(["a", "b", "c", "d", "e"])]).failed).toBe(false);
  });

  it("fails when too few metrics could be compared, whatever the reason", () => {
    const none = compare([base], [{ metrics: {} }], { ...DEFAULTS, allowMissing: true });
    expect(none.failed).toBe(true);
    expect(none.reasons).toEqual(["Only 0 metrics could be compared, 2 were needed."]);
    const one = compare([base], [both(["a"])], { ...DEFAULTS, allowMissing: true });
    expect(one.reasons).toEqual(["Only 1 metrics could be compared, 2 were needed."]);
    expect(compare([base], [both(["a", "b"])], { ...DEFAULTS, allowMissing: true }).failed).toBe(
      false,
    );
    expect(
      compare([base], [both(["a"])], { ...DEFAULTS, allowMissing: true, minCompared: 1 }).failed,
    ).toBe(false);
  });
});

describe("two engines that did not do the same work", () => {
  const withCheck = (check: number): Result => ({
    metrics: { validate: { ...throughput(100), check } },
  });

  it("are not like for like, and the table says so without failing", () => {
    const verdict = compare([withCheck(1), withCheck(1)], [withCheck(99), withCheck(99)]);
    expect(verdict.rows[0]?.sameWork).toBe(false);
    expect(markdown(verdict, DEFAULTS, [2, 2])).toContain(
      "(the two engines did not return the same",
    );
    expect(compare([withCheck(1)], [withCheck(1)]).rows[0]?.sameWork).toBe(true);
    // A call that returns different things from one run to the next is not like for like either.
    expect(compare([withCheck(1), withCheck(2)], [withCheck(1)]).rows[0]?.sameWork).toBe(false);
    expect(compare([withCheck(1)], [withCheck(1), withCheck(2)]).rows[0]?.sameWork).toBe(false);
    // No check on either side (an older result): nothing to compare.
    expect(compare([base0()], [base0()]).rows[0]?.sameWork).toBe(true);
  });
});

function base0(): Result {
  return { metrics: { validate: throughput(100) } };
}

describe("a quantity of memory", () => {
  const base = runs("tree", memory, [1000, 1000, 1000]);

  it("that grows by more than the threshold fails, by less passes", () => {
    expect(status(base, runs("tree", memory, [1240, 1240, 1240]), "tree")).toBe("ok");
    expect(status(base, runs("tree", memory, [1250, 1250, 1250]), "tree")).toBe("ok");
    expect(status(base, runs("tree", memory, [1260, 1260, 1260]), "tree")).toBe("regression");
    expect(status(base, runs("tree", memory, [1000, 1000, 1000]), "tree")).toBe("ok");
  });

  it("that grows in one run only does not fail, and one that falls is better", () => {
    expect(status(base, runs("tree", memory, [1500, 1000, 1000]), "tree")).toBe("noisy");
    expect(compare(base, runs("tree", memory, [1500, 1000, 1000])).failed).toBe(false);
    expect(status(base, runs("tree", memory, [700, 700, 700]), "tree")).toBe("better");
  });

  it("that was nothing before is not a division by zero", () => {
    const zero = runs("tree", memory, [0, 0, 0]);
    expect(compare(zero, zero).failed).toBe(false);
    const grown = compare(zero, runs("tree", memory, [5, 5, 5]));
    expect(grown.rows.find((row) => row.name === "tree")?.change).toBe(0);
    expect(grown.failed).toBe(false);
  });
});

describe("the summary", () => {
  it("is a table with every metric, its change and what was decided", () => {
    const base = runs("parse", throughput, [100, 100, 100]);
    const slow = runs("parse", throughput, [60, 60, 60]);
    const text = markdown(compare(base, slow), DEFAULTS, [3, 3]);
    expect(text).toContain("3 runs of the base and 3 of the pull request");
    expect(text).toContain(
      "| parse (MB/s) | 100 | 60.0 | -40.0 % | 0.0 % / 0.0 % | **REGRESSION** |",
    );
    expect(text).toContain("| steady (MB/s) | 100 | 100 | +0.0 % | 0.0 % / 0.0 % | ok |");
    expect(text).toContain("**The gate fails.** The engine got slower or hungrier: parse.");
    expect(markdown(compare(base, base), DEFAULTS, [3, 3])).toContain("The gate passes.");
    // A change that rounds to zero is not written as a loss.
    const tiny = markdown(
      compare(
        runs("parse", throughput, [100, 100, 100]),
        runs("parse", throughput, [99.99, 99.99, 99.99]),
      ),
      DEFAULTS,
      [3, 3],
    );
    expect(tiny).toContain("| parse (MB/s) | 100 | 100.0 | +0.0 % |");
    expect(tiny).not.toContain("-0.0");
  });
});

describe("the command", () => {
  const folder = mkdtempSync(join(tmpdir(), "libredi-compare-"));
  afterAll(() => rmSync(folder, { recursive: true, force: true }));
  const file = (name: string, parse: number): string => {
    const path = join(folder, name);
    writeFileSync(path, JSON.stringify({ schema: 1, metrics: { parse: throughput(parse) } }));
    return path;
  };
  const script = fileURLToPath(new URL("./compare.ts", import.meta.url));
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
  const good = file("good.json", 100);
  const slow = file("slow.json", 50);

  it("exits 0 when the pull request is as fast, 1 when it is not", () => {
    expect(run("--base", good, "--pr", good, "--quiet").status).toBe(0);
    const failing = run("--base", good, "--pr", slow);
    expect(failing.status).toBe(1);
    expect(failing.stdout).toContain("**REGRESSION**");
  });

  it("turns the answer round with --expect-fail: it proves that the gate can fail", () => {
    expect(run("--base", good, "--pr", slow, "--quiet", "--expect-fail").status).toBe(0);
    expect(run("--base", good, "--pr", good, "--quiet", "--expect-fail").status).toBe(1);
  });

  it("writes the table where --summary says, and takes the thresholds", () => {
    const summary = join(folder, "summary.md");
    run("--base", good, "--pr", slow, "--quiet", "--summary", summary);
    run("--base", good, "--pr", good, "--quiet", "--summary", summary);
    const text = readFileSync(summary, "utf8");
    expect(text.match(/\| Metric \|/g)).toHaveLength(2);
    expect(run("--base", good, "--pr", slow, "--quiet", "--max-slowdown=0.6").status).toBe(0);
  });

  it("fails when the pull request lacks a metric, unless --allow-missing says it is wanted", () => {
    const few = join(folder, "few.json");
    writeFileSync(few, JSON.stringify({ schema: 1, metrics: { other: throughput(100) } }));
    const both = join(folder, "both.json");
    writeFileSync(
      both,
      JSON.stringify({ schema: 1, metrics: { parse: throughput(100), other: throughput(100) } }),
    );
    const lacking = run("--base", both, "--pr", good);
    expect(lacking.status).toBe(1);
    expect(lacking.stdout).toContain("The pull request lacks metrics of the base (other)");
    expect(
      run("--base", both, "--pr", good, "--quiet", "--allow-missing", "--min-compared=1").status,
    ).toBe(0);
    // One metric in common, two wanted.
    expect(
      run("--base", both, "--pr", good, "--quiet", "--allow-missing", "--min-compared=2").status,
    ).toBe(1);
    // Nothing in common at all: whatever is allowed, there is nothing to compare.
    expect(run("--base", good, "--pr", few, "--quiet", "--allow-missing").status).toBe(1);
    expect(run("--base", good, "--pr", good, "--min-compared=x").status).toBe(2);
  });

  it("exits 2, and says why on standard error, for a command line or a file it cannot use", () => {
    const junk = join(folder, "junk.json");
    writeFileSync(junk, JSON.stringify({ hello: 1 }));
    const bad: [string[], string][] = [
      [[], "give at least one --base and one --pr"],
      [["--base", good], "give at least one --base and one --pr"],
      [["--base", good, "--pr", junk], "not a result of bench/gate.ts"],
      [["--base", good, "--pr", join(folder, "missing.json")], "ENOENT"],
      [["--base", good, "--pr", good, "--max-slowdown=2"], "between 0 and 1"],
      [["--base", good, "--pr", good, "--nope"], "nope"],
    ];
    for (const [args, why] of bad) {
      const result = run(...args);
      expect([result.status, result.stdout], args.join(" ")).toEqual([2, ""]);
      expect(result.stderr, args.join(" ")).toContain(why);
    }
  });
});

describe("the harness of the measurements", () => {
  const gate = fileURLToPath(new URL("./gate.ts", import.meta.url));
  const engine = fileURLToPath(new URL("../src", import.meta.url));
  const measure = (...args: string[]) => {
    const result = spawnSync(
      process.execPath,
      ["--expose-gc", gate, "--size-mb=0.4", "--runs=3", "--warmup=3", ...args],
      { encoding: "utf8", maxBuffer: 1 << 24 },
    );
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout) as Result & {
      settings: { slowdown: number };
      spent: { workMs: number; totalMs: number };
      engine: string;
    };
  };

  it("measures the engine it is given, and takes longer when asked to slow down", () => {
    const plain = measure(`--engine=${engine}`);
    expect(plain.engine).toBe(`${engine}/index.ts`);
    expect(Object.keys(plain.metrics)).toEqual([
      "tokenizer.mbps",
      "split.mbps",
      "split.msgps",
      "parse.mbps",
      "parse.msgps",
      "validate.mbps",
      "validate.msgps",
      "validateRegistry.mbps",
      "validateRegistry.msgps",
      "serializeData.mbps",
      "serializeData.msgps",
      "parse.workingBytes",
      "parseInterchanges.retainedBytes",
    ]);
    // Inside the slowed process, every timed call took eight times its own work: this is what
    // `--slowdown` promises, and it does not depend on how fast the machine is.
    const slow = measure("--slowdown=8");
    expect(slow.settings.slowdown).toBe(8);
    expect(slow.spent.totalMs / slow.spent.workMs).toBeGreaterThanOrEqual(7.8);
    expect(plain.spent.totalMs / plain.spent.workMs).toBeLessThan(1.1);
    // What the gate reads as a regression in every metric of time, and not in memory. The two
    // runs are separate processes on a machine that others share, and the JIT finishes optimising
    // the slowed one during its waits, so its calls can be faster than the plain ones (CI
    // measured 0.62 of the plain throughput for the tokenizer, not 0.25, when it was slowed four times;
    // on two busy cores, 9 metrics of 11 then showed it, and now and then 8): hence eight times, of
    // which 10 or 11 show. The comparison is tried up to three times, and fails only if it never holds.
    const holds = (first: typeof plain, slowed: typeof plain): string[] => {
      const problems: string[] = [];
      const verdict = compare([first, first], [slowed, slowed]);
      const regressions = verdict.rows.filter((row) => row.status === "regression").length;
      if (!verdict.failed || regressions < 9) {
        problems.push(`the gate saw ${regressions} regressions, 9 or more were expected`);
      }
      if (verdict.rows.find((row) => row.name === "parse.workingBytes")?.status !== "ok") {
        problems.push("parse.workingBytes is not ok");
      }
      return problems;
    };
    let problems = holds(plain, slow);
    for (let attempt = 2; attempt <= 3 && problems.length > 0; attempt++) {
      problems = holds(measure(`--engine=${engine}`), measure("--slowdown=8"));
    }
    expect(problems).toEqual([]);
  }, 60_000);

  it("measures what an engine has and leaves out what it lacks, for an API that changed", () => {
    // An engine of the past: it has the tokenizer and the validator and nothing else.
    const folder = mkdtempSync(join(tmpdir(), "libredi-engine-"));
    try {
      writeFileSync(
        join(folder, "index.ts"),
        `export { Tokenizer, validate } from ${JSON.stringify(join(engine, "index.ts"))};\n`,
      );
      const old = measure(`--engine=${folder}`);
      expect(Object.keys(old.metrics)).toEqual([
        "tokenizer.mbps",
        "validate.mbps",
        "validate.msgps",
        "validateRegistry.mbps",
        "validateRegistry.msgps",
      ]);
      // Against today's, the others are only on one side, and that is not a regression.
      const today = measure(`--engine=${engine}`);
      // What is looked at is which metrics each side has, not how fast two processes happened to be on
      // a machine that others share: the values are made equal.
      const levelled = (result: Result): Result => ({
        metrics: Object.fromEntries(
          Object.entries(result.metrics).map(([name, metric]) => [name, { ...metric, value: 100 }]),
        ),
      });
      const verdict = compare([levelled(old)], [levelled(today)]);
      expect(
        verdict.rows.filter((row) => row.status === "only-pr").map((row) => row.name),
      ).toContain("parse.mbps");
      expect(verdict.rows.some((row) => row.status === "only-base")).toBe(false);
      expect(verdict.failed).toBe(false);
      // The other way round, a pull request whose engine lost the APIs fails: the gate is not disarmed.
      const lost = compare([levelled(today)], [levelled(old)]);
      expect(lost.failed).toBe(true);
      expect(lost.reasons.join(" ")).toContain(
        "The pull request lacks metrics of the base (parse.mbps",
      );
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }, 60_000);

  it("refuses an option it does not know", () => {
    const result = spawnSync(process.execPath, ["--expose-gc", gate, "--nope"], {
      encoding: "utf8",
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Unknown option --nope");
  });
});
