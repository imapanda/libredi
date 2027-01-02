import { describe, expect, it } from "vitest";
import { ApiError, createApiClient, isTemporary } from "./index.ts";
import { buildUrl } from "./transport.ts";

interface Recorded {
  url: string;
  init: RequestInit;
}

function fakeFetch(respond: (url: string) => Response): { fetch: typeof fetch; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return respond(String(input));
  }) as typeof fetch;
  return { fetch: fetchImpl, calls };
}

const json = (body: unknown, status = 200, type = "application/json") =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": type, "x-request-id": "srv-1" },
  });

describe("the API client", () => {
  it("calls the operation's route under the base URL and returns the body", async () => {
    const { fetch, calls } = fakeFetch(() => json({ status: "ok", service: "api" }));
    const client = createApiClient({ baseUrl: "http://proxy/api/", fetch });
    await expect(client.getHealth()).resolves.toEqual({ status: "ok", service: "api" });
    expect(calls[0]?.url).toBe("http://proxy/api/healthz");
    expect(calls[0]?.init.method).toBe("GET");
  });

  it("sends the token, the request id and the trace context", async () => {
    const { fetch, calls } = fakeFetch(() => json({ status: "ok", service: "api" }));
    let token = "first";
    const client = createApiClient({ baseUrl: "/api", fetch, token: () => token });
    const traceparent = "00-12345678901234567890123456789012-1234567890123456-01";
    await client.getHealth({ requestId: "req-1", traceparent });
    token = "second";
    await client.getHealth();
    const headers = calls.map((call) => new Headers(call.init.headers));
    expect(headers[0]?.get("authorization")).toBe("Bearer first");
    expect(headers[0]?.get("x-request-id")).toBe("req-1");
    expect(headers[0]?.get("traceparent")).toBe(traceparent);
    expect(headers[1]?.get("authorization")).toBe("Bearer second");
  });

  it("returns the body of every documented status, such as a 503 readiness", async () => {
    const notReady = { status: "not_ready", service: "api", checks: { database: "failed" } };
    const { fetch } = fakeFetch(() => json(notReady, 503));
    const client = createApiClient({ baseUrl: "/api", fetch });
    await expect(client.getReadiness()).resolves.toEqual(notReady);
  });

  it("throws an ApiError that carries the problem document and the request id", async () => {
    const problem = { type: "about:blank", title: "Not Found", status: 404, detail: "gone" };
    const { fetch } = fakeFetch(() => json(problem, 404, "application/problem+json"));
    const client = createApiClient({ baseUrl: "/api", fetch });
    const error = await client.getHealth().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 404, problem, requestId: "srv-1" });
    expect((error as ApiError).message).toContain("gone");
  });

  it("gives the seconds that Retry-After asks for, and says which failures may pass", async () => {
    const answer = async (status: number, headers: Record<string, string> = {}) => {
      const { fetch } = fakeFetch(
        () =>
          new Response("{}", {
            status,
            headers: { "content-type": "application/json", ...headers },
          }),
      );
      const client = createApiClient({ baseUrl: "/api", fetch });
      return (await client.getHealth().catch((caught: unknown) => caught)) as ApiError;
    };
    expect((await answer(503, { "retry-after": "7" })).retryAfterSeconds).toBe(7);
    expect((await answer(503)).retryAfterSeconds).toBeUndefined();
    const date = "Wed, 21 Oct 2030 07:28:00 GMT";
    expect((await answer(503, { "retry-after": date })).retryAfterSeconds).toBeUndefined();
    for (const status of [408, 429, 502, 503, 504]) {
      expect(isTemporary(await answer(status)), String(status)).toBe(true);
    }
    for (const status of [400, 401, 403, 404, 409, 422, 500]) {
      expect(isTemporary(await answer(status)), String(status)).toBe(false);
    }
    expect(isTemporary(new ApiError("no answer", 0))).toBe(true);
    const refused = (details: object) =>
      new ApiError("not made", 0, undefined, undefined, undefined, {
        noAnswer: "refused",
        ...details,
      });
    expect(isTemporary(refused({ retryAfterSeconds: 5 }))).toBe(true); // a breaker that is open
    expect(isTemporary(refused({}))).toBe(false); // a header that is not valid
    expect(isTemporary(new TypeError("a bug"))).toBe(false);
  });

  it("turns a network failure or a timeout into an ApiError with status 0", async () => {
    const hanging = ((_input: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      })) as typeof fetch;
    const client = createApiClient({ baseUrl: "/api", fetch: hanging, timeoutMs: 20 });
    await expect(client.getHealth()).rejects.toMatchObject({ name: "ApiError", status: 0 });
  });

  it.each([
    ["an HTML page from a proxy", "<html>Bad gateway</html>", 503],
    ["an empty body", "", 200],
  ])("throws an ApiError when a documented status comes with %s", async (_label, text, status) => {
    const { fetch } = fakeFetch(
      () => new Response(text, { status, headers: { "content-type": "text/html" } }),
    );
    const client = createApiClient({ baseUrl: "/api", fetch });
    await expect(client.getReadiness()).rejects.toMatchObject({ name: "ApiError", status });
  });

  it("sends per-call headers", async () => {
    const { fetch, calls } = fakeFetch(() => json({ status: "ok", service: "api" }));
    await createApiClient({ baseUrl: "/api", fetch }).getHealth({
      headers: { "idempotency-key": "k-1" },
    });
    expect(new Headers(calls[0]?.init.headers).get("idempotency-key")).toBe("k-1");
  });

  it("reports an invalid token or header as an ApiError, not a TypeError", async () => {
    const { fetch } = fakeFetch(() => json({ status: "ok", service: "api" }));
    const client = createApiClient({ baseUrl: "/api", fetch, token: "line\nbreak" });
    await expect(client.getHealth()).rejects.toMatchObject({ name: "ApiError", status: 0 });
  });

  it("sends header parameters and binary bodies as they are", async () => {
    const message = { id: "m" };
    const { fetch, calls } = fakeFetch(() => json(message, 201));
    const client = createApiClient({ baseUrl: "/api", fetch });
    const bytes = new TextEncoder().encode("UNA:+.? 'UNB+UNOC:3'");
    await client.receiveMessage({
      query: { environment: "test", partnerId: "7" },
      headers: { "Idempotency-Key": "k-1" },
      body: bytes,
    });
    const headers = new Headers(calls[0]?.init.headers);
    expect(calls[0]?.url).toBe("/api/messages?environment=test&partnerId=7");
    expect(headers.get("idempotency-key")).toBe("k-1");
    expect(headers.get("content-type")).toBe("application/octet-stream");
    expect(calls[0]?.init.body).toBe(bytes);
  });

  it("returns the bytes of a binary result, and still reads problems as JSON", async () => {
    const bytes = new Uint8Array([0, 1, 2, 255]);
    const { fetch } = fakeFetch((url) =>
      url.endsWith("/1/content")
        ? new Response(bytes, { status: 200 })
        : json({ type: "about:blank", title: "Not Found", status: 404 }, 404),
    );
    const client = createApiClient({ baseUrl: "/api", fetch });
    await expect(client.getMessageContent({ params: { id: "1" } })).resolves.toEqual(bytes);
    await expect(client.getMessageContent({ params: { id: "2" } })).rejects.toMatchObject({
      status: 404,
      problem: { title: "Not Found" },
    });
  });

  it("builds URLs with encoded path parameters and without undefined query values", () => {
    const route = { method: "GET", path: "/partners/{id}", statuses: [200] };
    expect(
      buildUrl("/api", route, { params: { id: "a/b c" }, query: { q: "x y", skip: undefined } }),
    ).toBe("/api/partners/a%2Fb%20c?q=x+y");
    expect(() => buildUrl("/api", route, {})).toThrow(/missing path parameter "id"/);
  });
});
