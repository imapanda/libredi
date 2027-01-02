import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  type Breaker,
  type ClientOptions,
  createApiClient,
  judgeApi,
  nothingWasDone,
} from "./index.ts";

/*
 * The client when the api does not answer as it should: what it makes again, when, and what its
 * caller is told. The api is a list of answers, given in order; the time is the test's.
 */

type Answer = Response | Error | "hangs";

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
const problem = (status: number, code?: string, retryAfter?: number) =>
  json(
    { type: "about:blank", title: "No", status, detail: "Not now.", ...(code && { code }) },
    status,
    retryAfter === undefined ? {} : { "retry-after": String(retryAfter) },
  );
const health = () => json({ status: "ok", service: "api" });
const reset = () => new TypeError("fetch failed");

/** A client of an api that gives these answers, and the headers and times of the calls it got. */
function against(answers: Answer[], options: Partial<ClientOptions> = {}) {
  const calls: { headers: Headers; at: number; signal: unknown }[] = [];
  const left = [...answers];
  const fetch = ((_input: unknown, init: RequestInit) => {
    calls.push({
      headers: new Headers(init.headers),
      at: Math.round(performance.now()),
      signal: init.signal,
    });
    const answer = left.shift();
    if (answer === undefined) throw new Error("one call too many");
    if (answer === "hangs") {
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    }
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
  }) as typeof globalThis.fetch;
  const api = createApiClient({ baseUrl: "/api", fetch, random: () => 1, ...options });
  return { api, calls };
}

const failureOf = (call: Promise<unknown>) =>
  call.then(
    () => undefined,
    (error: unknown) => error as ApiError,
  );

const file = { query: { environment: "test", partnerId: "7" }, body: "UNB+UNOC:3'" } as const;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("a call that fails", () => {
  it("is made again for a read, later and later, until it is answered", async () => {
    const { api, calls } = against([reset(), problem(502), health()]);
    const call = api.getHealth();
    await vi.runAllTimersAsync();
    await expect(call).resolves.toEqual({ status: "ok", service: "api" });
    const [first, second, third] = calls.map((made) => made.at) as [number, number, number];
    expect([second - first, third - second]).toEqual([250, 500]);
  });

  it("is made three times at most, and the last failure is told, with how many there were", async () => {
    const { api, calls } = against([reset(), reset(), problem(503, "DATABASE_UNAVAILABLE", 1)]);
    const failure = failureOf(api.getHealth());
    await vi.runAllTimersAsync();
    expect(await failure).toMatchObject({
      status: 503,
      code: "DATABASE_UNAVAILABLE",
      retryAfterSeconds: 1,
      attempts: 3,
    });
    expect(calls).toHaveLength(3);
  });

  it("is made again no sooner than the api asks", async () => {
    const { api, calls } = against([problem(503, "OVERLOADED", 2), health()], { random: () => 0 });
    const call = api.getHealth();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await call;
    expect(calls).toHaveLength(2);
  });

  it("is not made again when the api asks for a longer wait: its caller is told how long", async () => {
    const { api, calls } = against([problem(429, "RATE_LIMITED", 42)]);
    expect(await failureOf(api.getHealth())).toMatchObject({
      status: 429,
      code: "RATE_LIMITED",
      retryAfterSeconds: 42,
      attempts: 1,
    });
    expect(calls).toHaveLength(1);
  });

  it("is not made again when its time would be over first", async () => {
    const { api, calls } = against([problem(503, "OVERLOADED", 3)], { timeoutMs: 3_000 });
    expect(await failureOf(api.getHealth())).toMatchObject({ status: 503, code: "OVERLOADED" });
    expect(calls).toHaveLength(1);
  });

  it("is not made again once its caller has left", async () => {
    const { api, calls } = against([reset()]);
    const left = new AbortController();
    const failure = failureOf(api.getHealth({ signal: left.signal }));
    await vi.advanceTimersByTimeAsync(10);
    left.abort();
    expect(await failure).toMatchObject({ noAnswer: "cancelled", attempts: 1 });
    await vi.runAllTimersAsync();
    expect(calls).toHaveLength(1);
  });

  it("is made once when the client, or its caller, does not want more", async () => {
    const never = against([reset()], { retry: false });
    await failureOf(never.api.getHealth());
    expect(never.calls).toHaveLength(1);
    const once = against([reset()]);
    await failureOf(once.api.getHealth({ retry: false }));
    expect(once.calls).toHaveLength(1);
  });
});

describe("a change that fails", () => {
  const create = {
    params: { environment: "test" },
    body: { name: "Retail Example", identifiers: [] },
  };

  it("is not made again when it may have been made", async () => {
    for (const answer of [reset(), problem(502), problem(503, "INTERRUPTED", 1)]) {
      const { api, calls } = against([answer]);
      expect(await failureOf(api.createPartner(create))).toBeInstanceOf(ApiError);
      expect(calls).toHaveLength(1);
    }
  });

  it("is made again after a refusal that says that nothing was done", async () => {
    const { api, calls } = against([problem(503, "OVERLOADED", 1), json({ id: "1" }, 201)]);
    const call = api.createPartner(create);
    await vi.runAllTimersAsync();
    await expect(call).resolves.toEqual({ id: "1" });
    expect(calls.map((made) => made.headers.has("idempotency-key"))).toEqual([false, false]);
  });

  it("is made again with the same Idempotency-Key, which the client chooses when none is given", async () => {
    const { api, calls } = against([reset(), json({ id: "m" }, 201), json({ id: "n" }, 201)]);
    const call = api.receiveMessage(file);
    await vi.runAllTimersAsync();
    await expect(call).resolves.toEqual({ id: "m" });
    await api.receiveMessage(file);
    const [first, again, other] = calls.map((made) => made.headers.get("idempotency-key"));
    expect(first).toMatch(/^call-[0-9a-f]{32}$/);
    expect(again).toBe(first);
    expect(other).not.toBe(first);
  });

  it("keeps the Idempotency-Key its caller gives", async () => {
    const { api, calls } = against([reset(), json({ id: "m" }, 201)]);
    const call = api.receiveMessage({ ...file, headers: { "Idempotency-Key": "orders-1" } });
    await vi.runAllTimersAsync();
    await call;
    expect(calls.map((made) => made.headers.get("idempotency-key"))).toEqual([
      "orders-1",
      "orders-1",
    ]);
  });
});

describe("whether anything was done", () => {
  const create = {
    params: { environment: "test" },
    body: { name: "Retail Example", identifiers: [] },
  };
  const ended = async (answers: Answer[], call: "change" | "file") => {
    const { api } = against(answers);
    const failure = failureOf(
      call === "change" ? api.createPartner(create) : api.receiveMessage(file),
    );
    await vi.runAllTimersAsync();
    return nothingWasDone(await failure);
  };
  const full = () => problem(503, "OVERLOADED", 1);

  it("is no when every time was refused before any work, and perhaps otherwise", async () => {
    expect(await ended([full(), full(), full()], "change")).toBe(true);
    expect(await ended([problem(429, "RATE_LIMITED", 60)], "change")).toBe(true);
    expect(await ended([reset()], "change")).toBe(false);
    expect(await ended([problem(503, "INTERRUPTED", 1)], "change")).toBe(false);
    // Its first time may have been the one that counted, whatever the last one says.
    expect(await ended([reset(), full(), full()], "file")).toBe(false);
  });
});

describe("a call that is not answered", () => {
  it("ends at its time limit, and is not made again: the api may still be at it", async () => {
    vi.useRealTimers();
    const { api, calls } = against(["hangs"], { timeoutMs: 20 });
    expect(await failureOf(api.getHealth())).toMatchObject({
      status: 0,
      noAnswer: "timeout",
      attempts: 1,
    });
    expect(calls).toHaveLength(1);
  });

  it("has one time limit for all the times it is made", async () => {
    vi.useRealTimers();
    const { api, calls } = against([reset(), "hangs"], { timeoutMs: 60, random: () => 0 });
    expect(await failureOf(api.getHealth())).toMatchObject({ noAnswer: "timeout", attempts: 2 });
    expect(calls).toHaveLength(2);
    expect(calls[1]?.signal).toBe(calls[0]?.signal);
  });

  it("is not held against the api when it never left", async () => {
    const waited = Object.assign(new Error("too many calls wait"), { notSent: true });
    const { api, calls } = against([waited as Error]);
    const failure = await failureOf(api.receiveMessage(file));
    expect(failure).toMatchObject({ status: 0, noAnswer: "refused" });
    expect([judgeApi(failure), nothingWasDone(failure), calls.length]).toEqual([
      "unknown",
      true,
      1,
    ]);
  });

  it("says that its caller stopped it", async () => {
    vi.useRealTimers();
    const { api } = against(["hangs"]);
    const left = new AbortController();
    const failure = failureOf(api.getHealth({ signal: left.signal }));
    left.abort();
    expect(await failure).toMatchObject({ status: 0, noAnswer: "cancelled" });
  });

  it("says that whoever the client was made for has left", async () => {
    vi.useRealTimers();
    const left = new AbortController();
    const { api, calls } = against(["hangs", health()], { signal: left.signal });
    const failure = failureOf(api.getHealth());
    left.abort();
    const error = await failure;
    expect(error).toMatchObject({ status: 0, noAnswer: "cancelled", attempts: 1 });
    expect([judgeApi(error), calls.length]).toEqual(["unknown", 1]);
  });
});

describe("a client with a circuit breaker", () => {
  /** Lets `open` calls through, then refuses, as a circuit that has opened. */
  const breaker = (open: number) => {
    const seen: string[] = [];
    const run: Breaker["run"] = async (call) => {
      if (seen.length >= open) {
        seen.push("refused");
        throw Object.assign(new Error("api keeps failing"), {
          code: "CIRCUIT_OPEN",
          retryAfterMs: 4_200,
        });
      }
      try {
        const result = await call();
        seen.push("worked");
        return result;
      } catch (error) {
        seen.push(judgeApi(error));
        throw error;
      }
    };
    return { run, seen };
  };

  it("shows it every time the call is made", async () => {
    const circuit = breaker(3);
    const { api } = against([reset(), problem(503, "OVERLOADED", 1), health()], {
      breaker: circuit,
    });
    const call = api.getHealth();
    await vi.runAllTimersAsync();
    await call;
    expect(circuit.seen).toEqual(["failure", "answer", "worked"]);
  });

  it("does not make the call while it is open, and says when it may be made", async () => {
    const circuit = breaker(0);
    const { api, calls } = against([], { breaker: circuit });
    expect(await failureOf(api.getHealth())).toMatchObject({
      status: 0,
      noAnswer: "refused",
      attempts: 0,
      retryAfterSeconds: 5,
    });
    expect(calls).toHaveLength(0);
    expect(circuit.seen).toEqual(["refused"]);
  });

  it("stops making the call again when it opens, and tells what the api answered", async () => {
    const circuit = breaker(1);
    const { api, calls } = against([problem(503, "DATABASE_UNAVAILABLE", 3)], { breaker: circuit });
    const failure = failureOf(api.getHealth());
    await vi.runAllTimersAsync();
    expect(await failure).toMatchObject({ code: "DATABASE_UNAVAILABLE", attempts: 1 });
    expect(calls).toHaveLength(1);
  });
});
