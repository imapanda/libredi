import { DEFAULT_LIMITS, SLOW_ROUTE_TIMEOUT_MS, TEST_TIMEOUT_MS } from "@libredi/api/testing";
import { ApiError, createApiClient } from "@libredi/api-client";
import { describe, expect, it } from "vitest";
import {
  API_TIMEOUT_MS,
  apiFailure,
  changesOf,
  pageOf,
  partOf,
  SLOW_API_TIMEOUT_MS,
  sameValue,
  say,
  shortened,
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

describe("a long value given besides", () => {
  it("is cut, and says by how much", () => {
    expect(shortened({ a: 1 })).toEqual({ a: 1 });
    expect(shortened("x".repeat(30_000))).toEqual({
      json: `"${"x".repeat(19_999)}`,
      cut: "10002 characters more",
    });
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
