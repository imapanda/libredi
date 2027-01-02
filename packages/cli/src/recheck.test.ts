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

/** The flows of an environment: the chain of mapping versions of each, as `"1.2"`. */
type Flows = Record<string, { enabled?: boolean; runs: string[] }[]>;

/**
 * An instance's api that stores mappings, their versions as given by mapping id. Its flows run
 * the promoted ones in production unless it is said otherwise.
 */
async function instance(
  versions: Record<string, { status: string; document: unknown }[]>,
  flows: Flows = {
    test: [],
    production: Object.entries(versions).map(([id, list]) => ({
      runs: list.flatMap((v, i) => (v.status === "promoted" ? [`${id}.${i + 1}`] : [])),
    })),
  },
) {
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
    if (url.pathname === "/api/environments") {
      return json(200, {
        items: Object.keys(flows).map((key) => ({
          key,
          name: key,
          isProduction: key === "production",
        })),
      });
    }
    const environment = /^\/api\/environments\/([^/]+)\/flows$/.exec(url.pathname)?.[1];
    if (environment !== undefined) {
      return json(200, {
        items: (flows[environment] ?? []).map(({ enabled = true, runs }, i) => ({
          id: `${environment}-${i}`,
          environment,
          name: `Flow ${i}`,
          enabled,
          mappings: runs.map((run) => {
            const [mappingId, version] = run.split(".");
            return { mappingId, version: Number(version) };
          }),
        })),
      });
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
    const id = /^\/api\/mappings\/([^/]+)\/versions$/.exec(url.pathname)?.[1];
    if (id !== undefined && versions[id] !== undefined) {
      return json(200, {
        items: versions[id].map((v, i) => ({
          mappingId: id,
          version: i + 1,
          status: v.status,
          sha256: "0".repeat(64),
          document: v.document,
          createdAt: "2030-10-15T08:00:00Z",
          promotedAt: v.status === "promoted" ? "2030-10-15T09:00:00Z" : null,
        })),
      });
    }
    return json(404, { type: "about:blank", title: "Not Found", status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

/** The example, and the same mapping whose first fixture expects something it does not give. */
async function mappings() {
  const good = parse(await readFile(example, "utf8")) as Record<string, unknown>;
  const fixtures = good["fixtures"] as {
    input: Record<string, unknown>;
    expected: Record<string, unknown>;
  }[];
  const broken = {
    ...good,
    fixtures: [{ ...fixtures[0], expected: { ...fixtures[0]?.expected, extra: "x" } }],
  };
  // The mapping ignores the extra property, so the run passes: only the check of the fixture fails.
  const refused = {
    ...good,
    fixtures: [{ ...fixtures[0], input: { ...fixtures[0]?.input, colour: "red" } }],
  };
  return { good, broken, refused };
}

const recheck = (fetch: typeof globalThis.fetch) =>
  cli(["recheck", "--api", "https://edi.example.test/api"], {
    env: { LIBREDI_API_TOKEN: TOKEN },
    fetch,
  });

describe("libredi recheck", () => {
  it("fails on a version that an enabled flow runs, and says which", async () => {
    const { good, broken } = await mappings();
    const { fetch, calls } = await instance({
      "1": [
        { status: "promoted", document: good },
        { status: "draft", document: broken },
      ],
      "2": [{ status: "promoted", document: broken }],
    });
    const ran = await recheck(fetch);
    expect(ran.status).toBe(1);
    expect(ran.out).toContain(`Engine: ${MAPPING_ENGINE}.`);
    expect(ran.out).toMatch(/pass mapping 1 version 1 \([^)]*(\([^)]*\))?\): \d+ fixture/);
    expect(ran.out).toMatch(/FAIL mapping 2 version 1 .*: the output is not the one expected/);
    expect(ran.out).toContain("Result: 1 of the 2 versions that enabled flows run fails on");
    // A draft runs only in test: it is not part of the upgrade's question.
    expect(ran.out).not.toContain("mapping 1 version 2");
    // Nothing is written: these are reads.
    expect(calls).toEqual([
      "/api/environments",
      "/api/environments/test/flows",
      "/api/environments/production/flows",
      "/api/mappings",
      "/api/mappings/1/versions",
      "/api/mappings/2/versions",
    ]);
  });

  it("passes again once a version that failed is replaced in the flows (#652)", async () => {
    const { good, broken } = await mappings();
    const versions = {
      "1": [
        { status: "promoted", document: broken },
        { status: "promoted", document: good },
        { status: "retired", document: broken },
      ],
    };
    const before = await instance(versions, { production: [{ runs: ["1.1"] }] });
    expect((await recheck(before.fetch)).status).toBe(1);
    const after = await instance(versions, { production: [{ runs: ["1.2"] }] });
    const ran = await recheck(after.fetch);
    expect(ran.status).toBe(0);
    expect(ran.out).toContain("pass mapping 1 version 2");
    // The versions that only a replay runs are still checked, and said, and do not decide.
    expect(ran.out).toMatch(/warn mapping 1 version 1 .*, which no flow runs: the output is not/);
    expect(ran.out).toMatch(/warn mapping 1 version 3 .*, which no flow runs: the output is not/);
    expect(ran.out).not.toContain("FAIL mapping");
    expect(ran.out).toContain("only the replay of an old message: 2, of which 2 fail.");
    expect(ran.out).toContain("Result: the version that enabled flows run passes on");
  });

  it("counts every environment and every step of a chain, and no disabled flow", async () => {
    const { good, broken } = await mappings();
    const versions = {
      "1": [{ status: "promoted", document: good }],
      "2": [{ status: "promoted", document: broken }],
    };
    for (const [flows, status] of [
      [{ production: [{ runs: ["1.1", "2.1"] }] }, 1],
      [{ test: [{ runs: ["2.1"] }], production: [{ runs: ["1.1"] }] }, 1],
      [{ production: [{ runs: ["1.1"] }, { runs: ["2.1"], enabled: false }] }, 0],
    ] as const) {
      const { fetch } = await instance(versions, flows as unknown as Flows);
      const ran = await recheck(fetch);
      expect(ran.status, JSON.stringify(flows)).toBe(status);
      // Whoever enables that flow after the upgrade would run a version that fails.
      if (status === 0) {
        expect(ran.out).toMatch(/warn mapping 2 version 1 .*, which only a disabled flow runs/);
      }
    }
  });

  it("is no pass when no enabled flow runs a promoted version: nothing was checked", async () => {
    const { good } = await mappings();
    const versions = { "1": [{ status: "promoted", document: good }] };
    const { fetch } = await instance(versions, {
      test: [],
      production: [{ runs: ["1.1"], enabled: false }],
    });
    const ran = await recheck(fetch);
    expect(ran.status).toBe(3);
    expect(ran.err).toContain(
      "no enabled flow of the instance runs a promoted mapping version, so nothing was checked",
    );
  });

  it("is no pass when the token cannot read the flows of an environment", async () => {
    const { good } = await mappings();
    const { fetch } = await instance({ "1": [{ status: "promoted", document: good }] });
    const scoped = (async (input: string | URL | Request, init?: RequestInit) =>
      String(input).endsWith("/environments/production/flows")
        ? new Response(JSON.stringify({ type: "about:blank", title: "Forbidden", status: 403 }), {
            status: 403,
            headers: { "content-type": "application/problem+json" },
          })
        : fetch(input, init)) as typeof globalThis.fetch;
    const ran = await recheck(scoped);
    expect(ran.status).toBe(3);
    expect(ran.err).toContain(
      "the API answered 403: the token must be allowed in every environment",
    );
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
      `Result: the version that enabled flows run passes on ${MAPPING_ENGINE}.`,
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

  it("warns of a fixture that this release refuses, when the mapping gives what it expects (#652)", async () => {
    const { refused } = await mappings();
    const { fetch } = await instance({ "1": [{ status: "promoted", document: refused }] });
    const ran = await recheck(fetch);
    expect(ran.status).toBe(0);
    expect(ran.out).toContain("warn mapping 1 version 1");
    expect(ran.out).toContain(
      "the output is the one expected (1 fixture), but this release refuses 1 as a fixture",
    );
    expect(ran.out).toMatch(
      /FIXTURE_INVALID: input must NOT have additional properties \(colour\)/,
    );
  });

  it("still fails when such a fixture gives something else too", async () => {
    const { refused } = await mappings();
    const [fixture] = refused.fixtures;
    const both = { ...refused, fixtures: [{ ...fixture, expected: { nothing: "like it" } }] };
    const { fetch } = await instance({ "1": [{ status: "promoted", document: both }] });
    const ran = await recheck(fetch);
    expect(ran.status).toBe(1);
    expect(ran.out).toContain("FAIL mapping 1 version 1");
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
