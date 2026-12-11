import { describe, expect, it } from "vitest";
import { buildApp } from "./app.ts";
import { InMemoryTokenRepository } from "./auth/repository.ts";
import { TokenService } from "./auth/service.ts";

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
