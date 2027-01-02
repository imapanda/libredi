import { DEFAULT_LIMITS, SLOW_ROUTE_TIMEOUT_MS, TEST_TIMEOUT_MS } from "@libredi/api/testing";
import { ApiError, createApiClient } from "@libredi/api-client";
import { dataIn, MOST_DATA } from "@libredi/mcp-text";
import { describe, expect, it } from "vitest";
import {
  API_TIMEOUT_MS,
  apiFailure,
  changesOf,
  cursorPage,
  inParts,
  pageOf,
  partOf,
  SLOW_API_TIMEOUT_MS,
  sameValue,
  say,
} from "./tool.ts";

const textOf = (outcome: ReturnType<typeof apiFailure>) => outcome.content[0]?.text;

describe("a call of the api that fails", () => {
  it("is waited for longer than the api lets a route run: its own answer comes first", () => {
    expect(API_TIMEOUT_MS).toBeGreaterThan(DEFAULT_LIMITS.routeTimeoutMs);
    expect(API_TIMEOUT_MS).toBeGreaterThan(TEST_TIMEOUT_MS);
    expect(SLOW_API_TIMEOUT_MS).toBeGreaterThan(SLOW_ROUTE_TIMEOUT_MS);
  });

  it("says that an action without an answer may have been done", () => {
    const late = new ApiError("POST /x failed", 0, undefined, undefined, {
      name: "TimeoutError",
    });
    expect(textOf(apiFailure(late, { acted: true }))).toBe(
      "Error TIMEOUT: The API did not answer in time. Next: It may have been done all the same: read what is there before you call again.",
    );
    const down = new ApiError("GET /x failed", 0, undefined, undefined, new TypeError("fetch"));
    expect(textOf(apiFailure(down))).toBe(
      "Error UNAVAILABLE: The API cannot be reached. Next: Try again in a moment.",
    );
  });

  it("knows a call that took too long from an api that is not there, with the real client", async () => {
    const never = (async (_url: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      })) as typeof fetch;
    const api = createApiClient({ baseUrl: "http://api", fetch: never, timeoutMs: 20 });
    const error = await api.listMappings().catch((reason: unknown) => reason);
    expect(textOf(apiFailure(error, { acted: true }))).toMatch(
      /^Error TIMEOUT: The API did not answer in time\. Next: It may have been done/,
    );
  });

  it("gives the api's explanation as data, each part that does not fit named", () => {
    const refused = new ApiError("PATCH /x answered 400", 400, {
      type: "about:blank",
      title: "Bad Request",
      status: 400,
      detail: "The body does not match the schema.",
      errors: [{ location: "body", path: "/name", message: "Too short" }],
    });
    expect(textOf(apiFailure(refused))).toMatch(
      /^Error REJECTED: The API answered 400: .* Next: Correct the call as the data says, then call again\.\n.*\n<untrusted-content id="\w+">\nThe body does not match the schema\.\nbody\/name: Too short\n/,
    );
  });

  it("says what to do next, whatever the api answers, and that a failed action may be done", () => {
    const answered = (status: number) => new ApiError("x", status);
    const codes = [400, 401, 403, 404, 409, 413, 422, 429, 500, 502, 503].map(
      (status) =>
        /^Error ([A-Z_]+): .+ Next: .+/.exec(textOf(apiFailure(answered(status))) ?? "")?.[1],
    );
    expect(codes).toEqual([
      "REJECTED",
      "TOKEN_REFUSED",
      "FORBIDDEN",
      "NOT_FOUND",
      "CONFLICT",
      "REJECTED",
      "REJECTED",
      "RATE_LIMITED",
      "UNAVAILABLE",
      "UNAVAILABLE",
      "UNAVAILABLE",
    ]);
    expect(textOf(apiFailure(answered(502), { acted: true }))).toContain("It may have been done");
    expect(textOf(apiFailure(answered(429), { acted: true }))).toContain("nothing was done");
  });

  it("says when to call again, and that nothing was done, when the api says so", () => {
    const refused = (status: number, code?: string, retryAfterSeconds?: number) =>
      new ApiError(
        "x",
        status,
        { type: "about:blank", title: "No", status, ...(code === undefined ? {} : { code }) },
        undefined,
        undefined,
        { retryAfterSeconds },
      );
    const said = (error: ApiError, acted = false) => textOf(apiFailure(error, { acted }));
    expect(said(refused(503, "OVERLOADED", 3), true)).toBe(
      "Error UNAVAILABLE: The API is busy: nothing was done. Next: Try again in 3 seconds.",
    );
    expect(said(refused(429, "RATE_LIMITED", 42), true)).toContain("Next: Wait 42 seconds");
    expect(said(refused(503, "DATABASE_UNAVAILABLE", 9))).toBe(
      "Error UNAVAILABLE: The API answered 503: not now. Next: Try again in 9 seconds.",
    );
    expect(said(refused(501))).not.toContain("Try again");
    // Not called at all: the circuit breaker is open.
    const open = new ApiError("x", 0, undefined, undefined, undefined, {
      noAnswer: "refused",
      attempts: 0,
      retryAfterSeconds: 5,
    });
    expect(said(open, true)).toBe(
      "Error UNAVAILABLE: The API cannot be reached. Next: Try again in 5 seconds.",
    );
  });

  it("tells the log of a fault of this server, and the assistant that there was one", () => {
    const faults: unknown[] = [];
    const bug = new TypeError("a bug");
    const said = textOf(apiFailure(bug, { acted: true, onFault: (error) => faults.push(error) }));
    expect(said).toMatch(
      /^Error SERVER_FAULT: This server failed, and its log says why\. Next: It may have been done/,
    );
    expect(said).not.toContain("a bug");
    expect(faults).toEqual([bug]);
  });
});

/** Names long enough for a few items to fill an answer. */
const fields = (n: number) => Array.from({ length: 10 }, (_, i) => `${n}-${i}-${"x".repeat(900)}`);

describe("pages and parts", () => {
  it("say how many there are and where the next page starts", () => {
    const items = [1, 2, 3, 4, 5];
    expect(String(pageOf(items, { start: 0, limit: 10 }, say`flows`).said)).toBe("5 flows.");
    const page = pageOf(items, { start: 1, limit: 2 }, say`flows`);
    expect(page.items).toEqual([2, 3]);
    expect(String(page.said)).toBe(
      "5 flows, 2 to 3 given. More follow: call again with start 3 (2 left).",
    );
    expect(String(pageOf(items, { start: 4, limit: 2 }, say`flows`).said)).toBe(
      "5 flows, 5 to 5 given.",
    );
    expect(String(pageOf(items, { start: 9, limit: 2 }, say`flows`).said)).toBe(
      "5 flows, none from 9.",
    );
    expect(String(pageOf([], { start: 0, limit: 2 }, say`flows`).said)).toBe("0 flows.");
  });

  it("are measured as they are given: what an item leaves out takes no place", () => {
    const versions = Array.from({ length: 40 }, (_, n) => ({ n, document: "x".repeat(100_000) }));
    const all = pageOf(versions, { start: 0, limit: 50 }, say`versions`, ({ n }) => ({ n }));
    expect(all.items).toHaveLength(40);
    expect(String(all.said)).toBe("40 versions.");
  });

  it("end before their limit when the items are long, and the next starts where they ended", () => {
    const items = Array.from({ length: 30 }, (_, n) => ({ id: `id-${n}`, names: fields(n) }));
    const seen: unknown[] = [];
    for (let start = 0; start < items.length; ) {
      const page = pageOf(items, { start, limit: 100 }, say`items`);
      expect(page.items.length).toBeGreaterThan(0);
      expect(page.items.length).toBeLessThan(30);
      seen.push(...page.items);
      start += page.items.length;
    }
    expect(seen).toEqual(items);
    // By cursor: the id of the last item given, not the one of the API's page.
    const text = cursorPage({ items, nextCursor: "id-29" }, say`items`).content[0]?.text ?? "";
    const given = JSON.parse(dataIn(text) ?? "") as { id: string }[];
    expect(given.length).toBeLessThan(30);
    expect(text).toContain(`call again with cursor ${given.at(-1)?.id}.`);
    const last = cursorPage({ items: items.slice(0, 1), nextCursor: null }, say`items`);
    expect(last.content[0]?.text).toMatch(/^1 items\.\n/);
  });

  it("give every character of a text whose characters are shown longer than they are", () => {
    const hidden = "a\u00ad".repeat(60_000);
    let read = "";
    for (let start = 0; start < hidden.length; ) {
      const part = partOf(hidden, start, 100_000);
      if (part === undefined) break;
      const shown = inParts(say`It`, hidden, start, 100_000).content[0]?.text ?? "";
      expect(shown).not.toContain("cut here");
      expect(shown.length).toBeLessThan(MOST_DATA + 400);
      read += part.text;
      start = part.end;
    }
    expect(read).toBe(hidden);
  });

  it("never cut a character in two, and give the whole text once read to the end", () => {
    const text = "a\u{1F600}b\u{1F600}";
    let read = "";
    for (let start = 0; start < text.length; ) {
      const part = partOf(text, start, 2);
      if (part === undefined) break;
      read += part.text;
      expect(part.text.isWellFormed()).toBe(true);
      expect(part.end).toBeGreaterThan(start);
      start = part.end;
    }
    expect(read).toBe(text);
    expect(partOf(text, text.length)).toBeUndefined();
  });
});

describe("comparing", () => {
  it("takes no account of the order of keys, nor of a value left undefined", () => {
    expect(sameValue({ a: 1, b: [{ c: 2, d: null }] }, { b: [{ d: null, c: 2 }], a: 1 })).toBe(
      true,
    );
    expect(sameValue({ a: 1, b: undefined }, { a: 1 })).toBe(true);
    expect(sameValue([1, 2], [2, 1])).toBe(false);
    expect(changesOf({ name: "x", active: true }, { name: "x", active: false })).toEqual({
      active: { from: true, to: false },
    });
  });
});
