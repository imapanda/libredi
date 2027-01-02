import { describe, expect, it } from "vitest";
import { buildApp } from "./app.ts";
import { InMemoryTokenRepository } from "./auth/repository.ts";
import { TokenService } from "./auth/service.ts";
import { ArchiveObjectGone } from "./messages/intake.ts";

// Values of a partner's document, as an engine or a proxied service quotes them (#400).
const QUOTED = /12\.50|5412345000013/;

class Refused extends Error {
  override readonly name = "TranslatorUnavailable";
  readonly statusCode = 503;
  readonly expose = true;
  readonly code = "TRANSLATOR_DOWN";
}

async function setup(level: "info" | "debug") {
  const lines: string[] = [];
  const tokens = new TokenService(new InMemoryTokenRepository());
  const token = (await tokens.create({ name: "reader", role: "viewer" })).secret;
  const app = buildApp({
    tokens,
    logger: { level, stream: { write: (line: string) => lines.push(line) } },
    v1Routes: (scope) => {
      scope.get("/test/crash", { config: { access: "viewer" } }, () => {
        throw new TypeError("price 12.50 of GLN 5412345000013 is not a number");
      });
      scope.get("/test/refused", { config: { access: "viewer" } }, () => {
        throw new Refused("The translator quoted 12.50 back");
      });
      scope.get("/test/removing", { config: { access: "viewer" } }, () => {
        throw Object.assign(
          new Error('could not obtain lock on row in relation "archive_removals"'),
          {
            code: "55P03",
          },
        );
      });
      scope.get("/test/too-long", { config: { access: "viewer" } }, () => {
        throw Object.assign(new Error("canceling statement due to statement timeout"), {
          code: "57014",
        });
      });
      scope.get("/test/gone", { config: { access: "viewer" } }, () => {
        throw new ArchiveObjectGone("The archive object was removed while it was recorded.");
      });
    },
  });
  const get = (url: string) =>
    app.inject({ method: "GET", url, headers: { authorization: `Bearer ${token}` } });
  const parsed = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  return { get, lines, parsed };
}

describe("the api's logs of a failed request", () => {
  it("name the kind of error, never its text, from info up", async () => {
    const { get, lines, parsed } = await setup("info");
    expect((await get("/test/crash")).statusCode).toBe(500);
    const refused = await get("/test/refused");
    expect(refused.statusCode).toBe(503);
    expect(lines.join("\n")).not.toMatch(QUOTED);
    expect(parsed().filter((line) => line["msg"] === "request failed")).toMatchObject([
      { level: 50, errorName: "TypeError" },
    ]);
    expect(parsed().filter((line) => line["msg"] === "request refused")).toMatchObject([
      { level: 40, errorName: "TranslatorUnavailable", errorCode: "TRANSLATOR_DOWN" },
    ]);
  });

  it("give the text and the stack at debug, for an operator who asks", async () => {
    const { get, parsed } = await setup("debug");
    await get("/test/crash");
    const debug = parsed().filter(
      (line) => line["level"] === 20 && line["msg"] === "request failed",
    );
    expect(debug).toHaveLength(1);
    expect(JSON.stringify(debug[0])).toMatch(/12\.50/);
  });
});

describe("a request that met retention removing a file it records (packages/db 0021)", () => {
  it("is answered 503 with Retry-After, for the caller to store the file again and retry", async () => {
    const { get } = await setup("info");
    for (const url of ["/test/removing", "/test/gone"]) {
      const answer = await get(url);
      expect(answer.statusCode, url).toBe(503);
      expect(answer.headers["retry-after"], url).toBe("5");
    }
  });
});

describe("a request whose query the database stopped at the statement timeout", () => {
  it("is answered 503, saying to ask for less or later, and told to the operator", async () => {
    const { get, parsed } = await setup("info");
    const answer = await get("/test/too-long");
    expect(answer.statusCode).toBe(503);
    expect(answer.headers["retry-after"]).toBe("30");
    expect(answer.json().detail).toMatch(/took too long.*shorter period/s);
    // An operator has to see it: the query needs an index, or the machine is too small.
    expect(parsed().filter((line) => (line["level"] as number) > 40)).toMatchObject([
      { errorCode: "57014", msg: "request stopped: the database took too long" },
    ]);
  });
});

describe("a path that no route can read", () => {
  it.each([
    ["percent-encoding that is no text", "/messages/%FF%FE", 400],
    ["a broken percent-encoding", "/messages/%zz", 400],
    ["a part longer than any id", `/messages/${"x".repeat(200)}`, 414],
  ])("is a problem like any other: %s", async (_what, url, status) => {
    const { get } = await setup("info");
    const answer = await get(url);
    expect(answer.statusCode).toBe(status);
    expect(answer.headers).toMatchObject({
      "content-type": "application/problem+json; charset=utf-8",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
      "x-request-id": expect.any(String),
    });
    expect(answer.json()).toMatchObject({
      status,
      requestId: answer.headers["x-request-id"],
      detail: expect.any(String),
    });
    // What the caller sent is not quoted back.
    expect(answer.body).not.toContain(url.slice(-10));
  });
});

describe("an answer to a request with much wrong in it", () => {
  it("says what, within bounds, and not all the caller sent", async () => {
    const tokens = new TokenService(new InMemoryTokenRepository());
    const { secret } = await tokens.create({ name: "admin", role: "admin" });
    const app = buildApp({ tokens });
    const send = (payload: object) =>
      app.inject({
        method: "POST",
        url: "/environments/test/partners",
        headers: { authorization: `Bearer ${secret}` },
        payload,
      });
    const unknown = Object.fromEntries(Array.from({ length: 5_000 }, (_, i) => [`junk${i}`, 0]));
    const many = await send({ name: "x", ...unknown });
    expect(many.statusCode).toBe(400);
    expect(many.json().errors[0].message).toMatch(/junk0/);
    expect(many.body.length).toBeLessThan(1_000);
    const wrong = await send({ name: "x", identifiers: Array.from({ length: 50 }, () => 0) });
    expect(wrong.json().errors).toHaveLength(20);
  });
});
