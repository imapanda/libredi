import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { MAPPING_ENGINE } from "@libredi/mapping";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { withoutTrailingSlashes } from "./recheck.ts";
import { cli } from "./testing.ts";

const example = fileURLToPath(
  new URL("../../../contracts/mapping/examples/order-to-csv.mapping.yaml", import.meta.url),
);
const TOKEN = "libredi_0000000000000001_fictitious-token-for-the-tests-only-xxxx";

/** An instance's api that stores two mappings: the versions are as given, by mapping id. */
async function instance(versions: Record<string, { status: string; document: unknown }[]>) {
  const calls: string[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(url.pathname);
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    if (new Headers(init?.headers).get("authorization") !== `Bearer ${TOKEN}`) {
      return json(401, { type: "about:blank", title: "Unauthorized", status: 401 });
    }
    if (url.pathname === "/api/mappings") {
      return json(200, {
        items: Object.keys(versions).map((id) => ({
          id,
          name: `Mapping ${id}`,
          createdAt: "2030-10-15T08:00:00Z",
        })),
      });
    }
    const [, id, number] =
      /^\/api\/mappings\/([^/]+)\/versions(?:\/(\d+))?$/.exec(url.pathname) ?? [];
    if (id !== undefined && versions[id] !== undefined) {
      const all = versions[id].map((v, i) => ({
        mappingId: id,
        version: i + 1,
        status: v.status,
        sha256: "0".repeat(64),
        createdAt: "2030-10-15T08:00:00Z",
        promotedAt: v.status === "promoted" ? "2030-10-15T09:00:00Z" : null,
      }));
      if (number !== undefined) {
        const index = Number(number) - 1;
        return json(200, { ...all[index], document: versions[id][index]?.document });
      }
      // One version a page, newest first, without its document (#581).
      const before = Number(url.searchParams.get("cursor") ?? all.length + 1);
      return json(200, {
        items: [all[before - 2]],
        nextCursor: before > 2 ? String(before - 1) : null,
      });
    }
    return json(404, { type: "about:blank", title: "Not Found", status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

describe("libredi recheck", () => {
  it("runs the fixtures of the promoted and retired versions, never a draft, and says which fail", async () => {
    const good = parse(await readFile(example, "utf8")) as Record<string, unknown>;
    const fixtures = good["fixtures"] as { expected: Record<string, unknown> }[];
    // The same mapping, whose first fixture expects something it does not give.
    const broken = {
      ...good,
      fixtures: [{ ...fixtures[0], expected: { ...fixtures[0]?.expected, extra: "x" } }],
    };
    const { fetch, calls } = await instance({
      "1": [
        { status: "promoted", document: good },
        { status: "draft", document: broken },
      ],
      "2": [
        { status: "promoted", document: broken },
        { status: "retired", document: broken },
      ],
    });
    const ran = await cli(["recheck", "--api", "https://edi.example.test/api"], {
      env: { LIBREDI_API_TOKEN: TOKEN },
      fetch,
    });
    expect(ran.status).toBe(1);
    expect(ran.out).toContain(
      `Engine: ${MAPPING_ENGINE}. 2 promoted and 1 retired mapping versions.`,
    );
    expect(ran.out).toMatch(/pass mapping 1 version 1 \(.*\): \d+ fixtures/);
    expect(ran.out).toContain("FAIL mapping 2 version 1");
    // A retired version is kept for replays, which run it: it is checked too (review).
    expect(ran.out).toContain("FAIL mapping 2 version 2");
    expect(ran.out).toContain("Result: 2 of 3 versions fail");
    // A draft runs only in test: it is not part of the upgrade's question.
    expect(ran.out).not.toContain("mapping 1 version 2");
    expect(calls).toEqual([
      "/api/mappings",
      "/api/mappings/1/versions",
      "/api/mappings/1/versions",
      "/api/mappings/1/versions/1",
      "/api/mappings/2/versions",
      "/api/mappings/2/versions/2",
      "/api/mappings/2/versions",
      "/api/mappings/2/versions/1",
    ]);
  });

  it("reads an instance from before the pages, which gives every version at once", async () => {
    const good = parse(await readFile(example, "utf8"));
    const { fetch: paged } = await instance({
      "1": [
        { status: "retired", document: good },
        { status: "promoted", document: good },
      ],
    });
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (!url.pathname.endsWith("/versions")) return paged(input, init);
      const version = (number: number, status: string) => ({
        mappingId: "1",
        version: number,
        status,
        sha256: "0".repeat(64),
        document: good,
        createdAt: "2030-10-15T08:00:00Z",
        promotedAt: null,
      });
      return Response.json({ items: [version(2, "promoted"), version(1, "retired")] });
    }) as typeof globalThis.fetch;
    const ran = await cli(["recheck", "--api", "https://edi.example.test/api"], {
      env: { LIBREDI_API_TOKEN: TOKEN },
      fetch,
    });
    expect(ran.status, ran.err).toBe(0);
    expect(ran.out).toContain("1 promoted and 1 retired mapping versions.");
  });

  it("stops at a page that fails or does not move on, and says nothing passed", async () => {
    const good = parse(await readFile(example, "utf8"));
    const { fetch: paged } = await instance({
      "1": Array.from({ length: 3 }, () => ({ status: "promoted" as const, document: good })),
    });
    for (const [answer, status] of [
      [() => new Response("{}", { status: 503 }), 4],
      [
        () =>
          Response.json({
            items: [{ mappingId: "1", version: 3, status: "draft", sha256: "0".repeat(64) }],
            nextCursor: "3",
          }),
        4,
      ],
    ] as const) {
      const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input instanceof Request ? input.url : input));
        return url.searchParams.has("cursor") ? answer() : paged(input, init);
      }) as typeof globalThis.fetch;
      const ran = await cli(["recheck", "--api", "https://edi.example.test/api"], {
        env: { LIBREDI_API_TOKEN: TOKEN },
        fetch,
      });
      expect(ran.status).toBe(status);
      expect(ran.out).not.toContain("Result:");
    }
  });

  it("passes when every promoted version passes, and changes nothing", async () => {
    const good = parse(await readFile(example, "utf8"));
    const { fetch } = await instance({ "1": [{ status: "promoted", document: good }] });
    const ran = await cli(["recheck"], {
      env: { LIBREDI_API_TOKEN: TOKEN, LIBREDI_API_URL: "https://edi.example.test/api/" },
      fetch,
    });
    expect(ran.status).toBe(0);
    expect(ran.out).toContain(
      `Result: the fixtures of every promoted and retired version pass on ${MAPPING_ENGINE}.`,
    );
  });

  it("says what is wrong with the command line, the token or the API", async () => {
    const { fetch } = await instance({});
    expect((await cli(["recheck"], { env: { LIBREDI_API_TOKEN: TOKEN }, fetch })).status).toBe(2);
    expect((await cli(["recheck", "--api", "ftp://x"], { env: {}, fetch })).status).toBe(2);
    expect((await cli(["recheck", "--api", "https://x.test/api"], { env: {}, fetch })).status).toBe(
      3,
    );
    const refused = await cli(["recheck", "--api", "https://x.test/api"], {
      env: {
        LIBREDI_API_TOKEN: "libredi_0000000000000002_another-fictitious-token-xxxxxxxxxxxxxxxx",
      },
      fetch,
    });
    expect(refused.status).toBe(3);
    expect(refused.err).toContain("the API answered 401");
    // A failure of the instance is not the caller's to fix.
    const down = (async () =>
      new Response(JSON.stringify({ type: "about:blank", title: "Unavailable", status: 503 }), {
        status: 503,
        headers: { "content-type": "application/problem+json" },
      })) as typeof globalThis.fetch;
    const failed = await cli(["recheck", "--api", "https://x.test/api"], {
      env: { LIBREDI_API_TOKEN: TOKEN },
      fetch: down,
    });
    expect(failed.status).toBe(4);
    // An instance asking to wait is not the caller's mistake either (review).
    const busy = (async () =>
      new Response(
        JSON.stringify({ type: "about:blank", title: "Too Many Requests", status: 429 }),
        {
          status: 429,
          headers: { "content-type": "application/problem+json" },
        },
      )) as typeof globalThis.fetch;
    const waited = await cli(["recheck", "--api", "https://x.test/api"], {
      env: { LIBREDI_API_TOKEN: TOKEN },
      fetch: busy,
      wait: async () => {},
    });
    expect(waited.status).toBe(4);
    // An instance without a promoted version checked nothing: no pass, in case it is the wrong
    // one (review).
    const empty = await cli(["recheck", "--api", "https://x.test/api"], {
      env: { LIBREDI_API_TOKEN: TOKEN },
      fetch,
    });
    expect(empty.status).toBe(3);
    expect(empty.err).toContain("no promoted mapping version, so nothing was checked");
  });

  it("goes at the pace of an instance that asks to wait, and reads no document twice", async () => {
    const good = parse(await readFile(example, "utf8")) as Record<string, unknown>;
    const versions = [
      { status: "promoted", document: good },
      { status: "promoted", document: good },
    ];
    const { fetch, calls } = await instance({ "1": versions });
    let asked = 0;
    const waits: number[] = [];
    const ran = await cli(["recheck", "--api", "https://edi.example.test/api"], {
      env: { LIBREDI_API_TOKEN: TOKEN },
      // One call in two is one too many.
      fetch: (async (...args: Parameters<typeof globalThis.fetch>) =>
        ++asked % 2 === 1
          ? new Response("{}", { status: 429 })
          : fetch(...args)) as typeof globalThis.fetch,
      wait: async (ms) => void waits.push(ms),
    });
    expect(ran.status).toBe(0);
    expect(ran.out).toContain("2 promoted and 0 retired mapping versions.");
    expect(waits).toHaveLength(calls.length);

    // An instance from before the pages lists the versions with their documents.
    const old = (async (input: string | URL | Request, init?: RequestInit) => {
      const { pathname } = new URL(String(input));
      if (!pathname.endsWith("/versions")) return fetch(input, init);
      const items = versions.map((version, index) => ({
        ...version,
        mappingId: "1",
        version: index + 1,
      }));
      return new Response(JSON.stringify({ items }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof globalThis.fetch;
    calls.length = 0;
    const before = await cli(["recheck", "--api", "https://edi.example.test/api"], {
      env: { LIBREDI_API_TOKEN: TOKEN },
      fetch: old,
    });
    expect(before.status).toBe(0);
    expect(calls).toEqual(["/api/mappings"]);
  });

  it("fails a version whose fixture is not a valid canonical document, as libredi test does (#537)", async () => {
    const good = parse(await readFile(example, "utf8")) as Record<string, unknown>;
    const fixtures = good["fixtures"] as { input: Record<string, unknown> }[];
    // The mapping ignores the extra property, so the run passes: only the check of the fixture fails.
    const invalid = {
      ...good,
      fixtures: [{ ...fixtures[0], input: { ...fixtures[0]?.input, colour: "red" } }],
    };
    const { fetch } = await instance({ "1": [{ status: "promoted", document: invalid }] });
    const ran = await cli(["recheck", "--api", "https://edi.example.test/api"], {
      env: { LIBREDI_API_TOKEN: TOKEN },
      fetch,
    });
    expect(ran.status).toBe(1);
    expect(ran.out).toContain("FAIL mapping 1 version 1");
    expect(ran.out).toMatch(
      /FIXTURE_INVALID: input must NOT have additional properties \(colour\)/,
    );
  });

  it("drops the trailing slashes of the URL in one pass, however many (CodeQL)", () => {
    expect(withoutTrailingSlashes("https://edi.example.test/api///")).toBe(
      "https://edi.example.test/api",
    );
    expect(withoutTrailingSlashes("https://edi.example.test/api")).toBe(
      "https://edi.example.test/api",
    );
    const many = `https://edi.example.test/${"/".repeat(200_000)}x`;
    const started = performance.now();
    expect(withoutTrailingSlashes(many)).toBe(many);
    expect(withoutTrailingSlashes(`${many}${"/".repeat(200_000)}`)).toBe(many);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
