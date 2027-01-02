import { describe, expect, it } from "vitest";
import { z } from "zod";
import { buildApp } from "./app.ts";
import { InMemoryTokenRepository } from "./auth/repository.ts";
import { TokenService } from "./auth/service.ts";
import { freeText, freeTextFields, inputProblem, MAX_JSON_DEPTH } from "./input.ts";
import type { ZodTypeProvider } from "./zod.ts";

const nested = (depth: number) => JSON.parse("[".repeat(depth) + "]".repeat(depth)) as unknown;

describe("what every request may hold (#580)", () => {
  it("is text that PostgreSQL keeps as it is, at any depth, names included", () => {
    expect(inputProblem({ a: ["b", { c: "é 𝄞 � \u0001\n" }], n: 1, x: null })).toBeUndefined();
    expect(inputProblem("plain")).toBeUndefined();
    expect(inputProblem("a\u0000")).toEqual({
      path: [],
      message: expect.stringContaining("U+0000"),
    });
    expect(inputProblem({ a: ["b", { c: "\u0000" }] })?.path).toEqual(["a", 1, "c"]);
    expect(inputProblem({ a: "\udc00\ud834" })?.path).toEqual(["a"]);
    // The path is written in the answer: the name as it can be.
    expect(inputProblem({ a: { "b\u0000\ud800": 1 } })?.path).toEqual(["a", "b��"]);
  });

  it(`is JSON of ${MAX_JSON_DEPTH} levels at most, however deep the caller made it`, () => {
    expect(inputProblem(nested(MAX_JSON_DEPTH))).toBeUndefined();
    const deep = inputProblem(nested(MAX_JSON_DEPTH + 1));
    expect(deep?.message).toBe(`The JSON nests deeper than ${MAX_JSON_DEPTH} levels.`);
    expect(inputProblem(nested(200_000))?.path.length).toBeLessThan(10);
  });

  it("reads once what the aliases of a YAML body hold a hundred times", () => {
    let reads = 0;
    const shared = new Proxy([1, 2, 3], {
      get(target, key) {
        if (key === "0") reads += 1;
        return Reflect.get(target, key);
      },
    });
    expect(inputProblem(Array.from({ length: 100 }, () => shared))).toBeUndefined();
    expect(reads).toBe(1);
  });

  it("leaves the text of a field marked free as it is, never its depth, nor the other fields", () => {
    const schema = z.strictObject({ free: freeText(z.unknown()), kept: z.string().optional() });
    const free = freeTextFields(schema);
    expect([...free]).toEqual(["free"]);
    expect(inputProblem({ free: { a: ["\u0000", { "\ud800": 1 }] } }, free)).toBeUndefined();
    expect(inputProblem({ free: nested(MAX_JSON_DEPTH) }, free)?.message).toMatch(/deeper/);
    expect(inputProblem({ free: "\u0000", kept: "\u0000" }, free)?.path).toEqual(["kept"]);
    // The name of the field marks it at the root of the body only.
    expect(inputProblem({ kept: { free: "\u0000" } }, free)?.path).toEqual(["kept", "free"]);
    expect(freeTextFields(z.string()).size).toBe(0);
  });

  it("is checked on a route that only declares its schemas, with where in the answer", async () => {
    const tokens = new TokenService(new InMemoryTokenRepository());
    const { secret } = await tokens.create({ name: "viewer", role: "viewer" });
    const app = buildApp({
      tokens,
      v1Routes: (scope) => {
        scope.withTypeProvider<ZodTypeProvider>().post(
          "/test/:name",
          {
            config: { access: "viewer" },
            schema: {
              params: z.strictObject({ name: z.string() }),
              querystring: z.strictObject({ q: z.string().optional() }),
              body: z.strictObject({ any: z.unknown() }),
              response: { 200: z.strictObject({ ok: z.boolean() }) },
            },
          },
          async () => ({ ok: true }),
        );
      },
    });
    const send = async (url: string, payload: object) =>
      (
        await app.inject({
          method: "POST",
          url,
          headers: { authorization: `Bearer ${secret}` },
          payload,
        })
      ).json();
    expect(await send("/test/x?q=y", { any: 1 })).toEqual({ ok: true });
    expect(await send("/test/x%00?q=y", { any: 1 })).toMatchObject({
      status: 400,
      errors: [{ location: "params", path: "/name" }],
    });
    expect(await send("/test/x?q=%00", { any: 1 })).toMatchObject({
      status: 400,
      errors: [{ location: "querystring", path: "/q" }],
    });
    expect(await send("/test/x", { any: { "a/b": ["\u0000"] } })).toMatchObject({
      status: 400,
      errors: [{ location: "body", path: "/any/a~1b/0" }],
    });
  });
});
