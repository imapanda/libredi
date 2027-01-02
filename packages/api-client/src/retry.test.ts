import { describe, expect, it } from "vitest";
import {
  canRetry,
  DEFAULT_RETRY,
  type Failure,
  type NoAnswer,
  verdictOf,
  waitBefore,
} from "./retry.ts";

const answered = (status: number, code?: string, retryAfterSeconds?: number): Failure => ({
  status,
  code,
  retryAfterSeconds,
  noAnswer: undefined,
});
/** An answer of the api itself, with its problem document. */
const refused = (status: number, code?: string): Failure => ({
  ...answered(status, code),
  problem: { type: "about:blank", title: "No", status },
});
const unanswered = (noAnswer: NoAnswer): Failure => ({
  status: 0,
  code: undefined,
  retryAfterSeconds: undefined,
  noAnswer,
});

describe("which failures are worth making the call again", () => {
  it.each([
    ["a full replica", answered(503, "OVERLOADED")],
    ["a replica that stops", answered(503, "SHUTTING_DOWN")],
    ["a partner whose files wait for each other", answered(503, "PARTNER_BUSY")],
    ["a limit of requests", answered(429, "RATE_LIMITED", 1)],
    ["a limit of a proxy", answered(429, undefined, 5)],
  ])("any call after %s: nothing was done", (_what, failure) => {
    expect(canRetry(failure, false)).toBe(true);
    expect(canRetry(failure, true)).toBe(true);
  });

  it.each([
    ["a connection that failed", unanswered("network")],
    ["a proxy that found no replica", answered(502)],
    ["a replica cut by its stop", answered(503, "INTERRUPTED")],
    ["a database that is down", answered(503, "DATABASE_UNAVAILABLE")],
    ["a 503 that says no more", answered(503)],
  ])("only one that can be repeated after %s: the change may have been made", (_what, failure) => {
    expect(canRetry(failure, false)).toBe(false);
    expect(canRetry(failure, true)).toBe(true);
  });

  it.each([
    ["the time limit of the client", unanswered("timeout")],
    ["the time limit of the route", answered(503, "ROUTE_TIMEOUT")],
    ["the time limit of a proxy", answered(504)],
    ["its caller, who stopped it", unanswered("cancelled")],
    ["a breaker that is open", unanswered("refused")],
    ["a refusal", answered(403)],
    ["a request that is wrong", answered(422)],
    ["a limit that does not say when", answered(429)],
    ["an error of the api", answered(500)],
    ["a code of a refusal under another status", answered(500, "OVERLOADED")],
  ])("none after %s", (_what, failure) => {
    expect(canRetry(failure, true)).toBe(false);
    expect(canRetry(failure, false)).toBe(false);
  });
});

describe("the wait before a call is made again", () => {
  const most = () => 1;

  it("is at random below a bound that doubles, up to the longest wait", () => {
    const failure = answered(503);
    expect([1, 2, 3].map((n) => waitBefore(n, failure, DEFAULT_RETRY, most))).toEqual([
      250, 500, 1_000,
    ]);
    expect(waitBefore(30, failure, DEFAULT_RETRY, most)).toBe(5_000);
    expect(waitBefore(3, failure, DEFAULT_RETRY, () => 0.5)).toBe(500);
    expect(waitBefore(3, failure, DEFAULT_RETRY, () => 0)).toBe(0);
  });

  it("is never shorter than what the api asks for, and still at random", () => {
    const failure = answered(503, "OVERLOADED", 2);
    expect(waitBefore(1, failure, DEFAULT_RETRY, () => 0)).toBe(2_000);
    expect(waitBefore(1, failure, DEFAULT_RETRY, most)).toBe(2_250);
  });

  it("is none when the api asks for longer than the longest: the caller decides", () => {
    expect(waitBefore(1, answered(429, "RATE_LIMITED", 5), DEFAULT_RETRY, () => 0)).toBe(5_000);
    expect(waitBefore(1, answered(429, "RATE_LIMITED", 6), DEFAULT_RETRY, () => 0)).toBeUndefined();
  });
});

describe("what a failure says of the api to a circuit breaker", () => {
  it("is that it is in trouble when nobody would get an answer", () => {
    for (const failure of [
      unanswered("network"),
      unanswered("timeout"),
      answered(502),
      answered(503),
      answered(504),
      answered(503, "DATABASE_UNAVAILABLE"),
    ]) {
      expect(verdictOf(failure), JSON.stringify(failure)).toBe("failure");
    }
  });

  it("is that it works when it refused this call, or when this call alone is the cause", () => {
    for (const failure of [
      answered(401),
      answered(404),
      answered(429),
      answered(500),
      refused(503, "OVERLOADED"),
      refused(503, "ROUTE_TIMEOUT"),
      refused(503, "ARCHIVE_UNAVAILABLE"),
      refused(503), // says why in words: something one caller uses is busy, or is not set up
    ]) {
      expect(verdictOf(failure), JSON.stringify(failure)).toBe("answer");
    }
  });

  it("is nothing when the caller stopped the call, or when one replica is stopping", () => {
    for (const failure of [
      unanswered("cancelled"),
      unanswered("refused"),
      answered(503, "SHUTTING_DOWN"),
      answered(503, "INTERRUPTED"),
    ]) {
      expect(verdictOf(failure), JSON.stringify(failure)).toBe("unknown");
    }
  });
});
