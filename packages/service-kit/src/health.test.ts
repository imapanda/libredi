import type { AddressInfo } from "node:net";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHealthServer } from "./health.ts";

const server = createHealthServer({ service: "demo" });
let base = "";

/*
 * Paths that are valid in a URL: the characters of RFC 3986 that a segment may hold, percent-encoded
 * bytes (valid or not), dot segments, and the names next to /healthz, with a query or a fragment.
 * It is not `fc.webPath()`: that one expands a table of every percent-encoded Unicode character when
 * it is built, which takes about 300 ms of CPU on a free machine and 3 s on a busy one, and on CI
 * that, not the requests (under a millisecond each), used up the 5 s of the test.
 */
const piece = fc.oneof(
  fc.string({
    unit: fc.constantFrom(..."AZaz09-._~!$&'()*+,;=:@"),
    maxLength: 8,
  }),
  fc.constantFrom(
    "healthz",
    "Healthz",
    "health",
    "%2e",
    "%2E",
    "%2f",
    "%2F",
    "%00",
    "%25",
    "%zz",
    "%",
    "%F0%9F%98%80",
    "%C3%A9",
    "%68ealthz",
    ".",
    "..",
  ),
);
const segment = fc.array(piece, { maxLength: 3 }).map((pieces) => pieces.join(""));
const paths = fc
  .tuple(
    fc.array(segment, { maxLength: 6 }),
    fc.constantFrom("", "", "", "?", "?probe=1", "?%00", "#fragment"),
  )
  .map(([segments, suffix]) => `/${segments.join("/")}${suffix}`);

// What the server sees once the client has resolved dot segments and dropped the fragment and query.
const isHealthz = (path: string): boolean =>
  new URL(`http://localhost${path}`).pathname === "/healthz";

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
});

describe("GET /healthz", () => {
  it("answers 200 with the service name, uncached", async () => {
    const response = await fetch(`${base}/healthz`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^application\/json/);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ status: "ok", service: "demo" });
  });

  it("ignores the query string", async () => {
    const response = await fetch(`${base}/healthz?probe=1`);
    expect(response.status).toBe(200);
  });

  it("answers HEAD with the headers of GET and no body", async () => {
    const get = await fetch(`${base}/healthz`);
    const head = await fetch(`${base}/healthz`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(get.headers.get("content-length"));
    expect(head.headers.get("content-type")).toBe(get.headers.get("content-type"));
    expect(await head.text()).toBe("");
  });

  it("rejects other methods with 405 and an Allow header", async () => {
    const response = await fetch(`${base}/healthz`, { method: "POST" });
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET, HEAD");
  });
});

describe("any other path", () => {
  it("answers 404 as a problem document", async () => {
    const response = await fetch(`${base}/nope`);
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toMatch(/^application\/problem\+json/);
    expect(await response.json()).toEqual({
      type: "about:blank",
      title: "Not Found",
      status: 404,
    });
  });

  it("answers 404 for every path except /healthz", async () => {
    await fc.assert(
      fc.asyncProperty(
        paths.filter((path) => !isHealthz(path)),
        async (path) => {
          const response = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(2_000) });
          // The body is read so that the connection is released, not left to the garbage collector.
          await response.arrayBuffer();
          expect(response.status, path).toBe(404);
        },
      ),
      {
        numRuns: 200,
        // The paths that sit next to /healthz and must not be taken for it.
        examples: [
          ["/healthz/"],
          ["//healthz"],
          ["/healthz%2F"],
          ["/Healthz"],
          ["/%68ealthz"],
          ["/healthz;x"],
          ["/healthz/."],
          ["/health"],
        ],
      },
    );
  });
});
