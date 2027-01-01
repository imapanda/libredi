import { beforeEach, describe, expect, it } from "vitest";
import {
  Circuit,
  CircuitOpenError,
  type CircuitState,
  FORGOTTEN_AFTER_MS,
  type Verdict,
} from "./circuit.ts";
import { Registry } from "./metrics.ts";

let now = 0;
let registry: Registry;
let states: [CircuitState, number][];

const circuit = (judge?: (error: unknown) => Verdict) =>
  new Circuit({
    dependency: "translator",
    failures: 3,
    openMs: 1_000,
    maxOpenMs: 3_000,
    now: () => now,
    registry,
    onChange: (state, openMs) => states.push([state, openMs]),
    ...(judge === undefined ? {} : { judge }),
  });

const down = () => Promise.reject(new Error("down"));
const up = () => Promise.resolve("up");
/** The error of a call, or what it gave. */
const outcome = (run: Promise<unknown>) => run.catch((error: unknown) => error);

/** A call that ends when the test says. */
function pending() {
  let settle: { resolve: (value: string) => void; reject: (error: Error) => void } | undefined;
  const promise = new Promise<string>((resolve, reject) => {
    settle = { resolve, reject };
  });
  return { call: () => promise, ...(settle as NonNullable<typeof settle>) };
}

beforeEach(() => {
  now = 0;
  registry = new Registry();
  states = [];
});

describe("a circuit", () => {
  it("lets every call through while the dependency works, or fails now and then", async () => {
    const c = circuit();
    for (const call of [down, down, up, down, down, up]) await outcome(c.run(call));
    expect(c.state).toBe("closed");
    expect(states).toEqual([]);
    expect(registry.render()).toContain('libredi_circuit_open{dependency="translator"} 0\n');
    expect(registry.render()).toContain(
      'libredi_dependency_failures_total{dependency="translator"} 4\n',
    );
  });

  it("opens after failures in a row: the next calls fail at once, without being made", async () => {
    const c = circuit();
    for (let i = 0; i < 3; i++) await outcome(c.run(down));
    now = 400;
    let made = 0;
    const refused = await outcome(
      c.run(async () => {
        made += 1;
      }),
    );
    expect(refused).toBeInstanceOf(CircuitOpenError);
    expect(refused).toMatchObject({ code: "CIRCUIT_OPEN", retryAfterMs: 600 });
    expect(made).toBe(0);
    expect(registry.render()).toContain('libredi_circuit_open{dependency="translator"} 1\n');
  });

  it("lets one call through after the delay, refuses the others meanwhile, and closes when it works", async () => {
    const c = circuit();
    for (let i = 0; i < 3; i++) await outcome(c.run(down));
    now = 1_000;
    const trying = pending();
    const first = c.run(trying.call);
    expect(c.state).toBe("half-open");
    expect(await outcome(c.run(up))).toBeInstanceOf(CircuitOpenError);
    expect(registry.render()).toContain('libredi_circuit_open{dependency="translator"} 1\n');
    trying.resolve("back");
    await expect(first).resolves.toBe("back");
    await expect(c.run(up)).resolves.toBe("up");
    expect(states).toEqual([
      ["open", 1_000],
      ["half-open", 0],
      ["closed", 0],
    ]);
    expect(registry.render()).toContain('libredi_circuit_open{dependency="translator"} 0\n');
  });

  it("stays open twice as long after each try that fails, up to a limit, then starts again at the first delay", async () => {
    const c = circuit();
    for (let i = 0; i < 3; i++) await outcome(c.run(down));
    for (const delay of [1_000, 2_000, 3_000]) {
      now += delay - 1;
      expect(await outcome(c.run(up))).toBeInstanceOf(CircuitOpenError);
      now += 1;
      expect(await outcome(c.run(down))).not.toBeInstanceOf(CircuitOpenError);
    }
    now += 3_000;
    await expect(c.run(up)).resolves.toBe("up");
    for (let i = 0; i < 3; i++) await outcome(c.run(down));
    expect(states.filter(([state]) => state === "open").map(([, openMs]) => openMs)).toEqual([
      1_000, 2_000, 3_000, 3_000, 1_000,
    ]);
  });

  it("does not count a refusal of the call, which proves that the dependency works", async () => {
    const c = circuit((error) => ((error as Error).message === "down" ? "failure" : "answer"));
    const refused = () => Promise.reject(new Error("the mapping fails on this document"));
    for (const call of [down, down, refused, down, down]) await outcome(c.run(call));
    expect(c.state).toBe("closed");
    await outcome(c.run(down));
    expect(c.state).toBe("open");
    now = 1_000;
    await outcome(c.run(refused));
    expect(c.state).toBe("closed");
  });

  it("learns nothing from a caller that gives up: the next call tries the dependency at once", async () => {
    const c = circuit((error) => ((error as Error).message === "down" ? "failure" : "unknown"));
    const gaveUp = () => Promise.reject(new Error("the lease was lost"));
    for (let i = 0; i < 10; i++) await outcome(c.run(gaveUp));
    expect(c.state).toBe("closed");
    for (const call of [down, down, gaveUp, down]) await outcome(c.run(call));
    expect(c.state).toBe("open");
    now = 1_000;
    await outcome(c.run(gaveUp));
    expect(c.state).toBe("open");
    await expect(c.run(up)).resolves.toBe("up");
    expect(c.state).toBe("closed");
  });

  it("is no longer told as open once nothing has asked it for a while", async () => {
    const c = circuit();
    for (let i = 0; i < 3; i++) await outcome(c.run(down));
    const open = 'libredi_circuit_open{dependency="translator"} 1\n';
    now = FORGOTTEN_AFTER_MS;
    expect(registry.render()).toContain(open);
    now += 1;
    expect(registry.render()).not.toContain(open);
    // Asked again, and the dependency still fails.
    await outcome(c.run(down));
    expect(registry.render()).toContain(open);
  });

  it("is not changed by a call that started before it opened and ends after", async () => {
    const c = circuit();
    const early = pending();
    const late = pending();
    const first = outcome(c.run(early.call));
    const second = outcome(c.run(late.call));
    for (let i = 0; i < 3; i++) await outcome(c.run(down));
    early.resolve("answered at last");
    await first;
    expect(c.state).toBe("open");
    now = 1_000;
    await c.run(up);
    expect(c.state).toBe("closed");
    late.reject(new Error("down"));
    await second;
    for (let i = 0; i < 2; i++) await outcome(c.run(down));
    expect(c.state).toBe("closed");
  });
});
