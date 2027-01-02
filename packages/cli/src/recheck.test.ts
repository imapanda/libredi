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

/** A document whose file the instance keeps damaged. */
const NOT_JSON = Symbol("not JSON");

/** A message of the instance: its flow, and its documents, kept or not. */
interface Message {
  readonly id: string;
  readonly environment?: string;
  readonly state?: string;
  /** The flow that mapped it: null for an acknowledgement, which no mapping reads. */
  readonly flow: string | null;
  /** Retention removed it between the list and its history. */
  readonly gone?: true;
  readonly documents: readonly { edifact?: unknown; canonical?: unknown; gone?: true }[];
}

/** The flows of an environment: the chain of mapping versions of each, as `"1.2"`. */
type Flows = Record<
  string,
  { enabled?: boolean; direction?: "inbound" | "outbound"; runs: string[] }[]
>;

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
  messages: Message[] = [],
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
        items: (flows[environment] ?? []).map(
          ({ enabled = true, direction = "outbound", runs }, i) => ({
            id: `${environment}-${i}`,
            environment,
            name: `Flow ${i}`,
            enabled,
            direction,
            mappings: runs.map((run) => {
              const [mappingId, version] = run.split(".");
              return { mappingId, version: Number(version) };
            }),
          }),
        ),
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
    if (url.pathname === "/api/messages") {
      const [environment, state] = ["environment", "state"].map((n) => url.searchParams.get(n));
      const items = messages
        .filter((m) => m.state === "moving" || (m.environment ?? "production") === environment)
        .filter((m) => m.state === "moving" || (m.state ?? "delivered") === state)
        .map(({ id }) => ({ id }))
        .slice(0, Number(url.searchParams.get("limit")));
      return json(200, { items, nextCursor: null });
    }
    const [, message, what, sha256] =
      /^\/api\/messages\/([^/]+)\/(history|files)\/?(.*)$/.exec(url.pathname) ?? [];
    const found = messages.find((m) => m.id === message);
    const shaOf = (position: number, form: string) =>
      `${position}${form === "edifact" ? "e" : "c"}`.padEnd(64, "0");
    if (found !== undefined && what === "history" && !found.gone) {
      const form = (position: number, name: "edifact" | "canonical", value: unknown) =>
        value === undefined ? null : { sha256: shaOf(position, name), size: 1 };
      return json(200, {
        processedWith: found.flow && { flow: { id: found.flow, name: "A flow" }, mappings: [] },
        documents: found.documents.map((document, i) => ({
          position: i + 1,
          edifact: form(i + 1, "edifact", document.edifact),
          canonical: form(i + 1, "canonical", document.canonical),
        })),
      });
    }
    for (const [i, document] of (found?.documents ?? []).entries()) {
      for (const name of ["edifact", "canonical"] as const) {
        if (sha256 === shaOf(i + 1, name) && document.gone === undefined) {
          const value = document[name];
          return new Response(value === NOT_JSON ? "{" : JSON.stringify(value), {
            headers: { "content-type": "application/octet-stream" },
          });
        }
      }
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
      "/api/mappings/1/versions",
      "/api/mappings/1/versions/1",
      "/api/mappings/2/versions",
      "/api/mappings/2/versions/1",
      "/api/environments",
      ...Array.from({ length: 6 }, () => "/api/messages"),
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
    expect(ran.out).toContain("the 2 versions that enabled flows run pass");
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
    expect(calls.filter((path) => path.startsWith("/api/mappings"))).toEqual(["/api/mappings"]);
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
      /FIXTURE_INVALID: input\.colour: it is not a property a canonical order has there/,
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

  describe("the messages mapped lately (#638)", () => {
    const folder = new URL("../../../examples/flows/", import.meta.url);
    const mappingOf = async (path: string) =>
      parse(await readFile(new URL(path, folder), "utf8")) as {
        fields: Record<string, unknown>;
        fixtures: { input: Record<string, unknown> }[];
      };
    /**
     * The recheck of an instance whose mappings each have one version, retired, then one that the
     * flow `production-0` runs, in the order given, or the flows given.
     */
    const recheckMessages = async (
      direction: "inbound" | "outbound",
      messages: Message[],
      documents: Record<string, unknown>,
      { args = [], flows }: { args?: string[]; flows?: Flows } = {},
    ) => {
      const versions = Object.fromEntries(
        Object.entries(documents).map(([id, document]) => [
          id,
          [
            { status: "retired", document },
            { status: "promoted", document },
          ],
        ]),
      );
      const runs = Object.keys(documents).map((id) => `${id}.2`);
      const { fetch, calls } = await instance(
        versions,
        flows ?? { test: [], production: [{ direction, runs }] },
        messages,
      );
      const ran = await cli(["recheck", "--api", "https://edi.example.test/api", ...args], {
        env: { LIBREDI_API_TOKEN: TOKEN },
        fetch,
      });
      return { ...ran, calls };
    };
    const flow = "production-0";
    const order = async () => {
      const mapping = await mappingOf("orders-to-csv/orders.mapping.yaml");
      return { mapping, tree: mapping.fixtures[0]?.input as Record<string, unknown> };
    };

    it("finds the message whose canonical document this release refuses, which no fixture shows", async () => {
      const invoices = await mappingOf("csv-to-invoic/customer-invoice.mapping.yaml");
      const partner = await mappingOf("csv-to-invoic/invoic.mapping.yaml");
      const good = invoices.fixtures[0]?.input as Record<string, Record<string, unknown>>;
      const late = { ...good, header: { ...good["header"], invoiceDate: "30/10/2030" } };
      const ran = await recheckMessages(
        "outbound",
        [
          { id: "aaaa", flow, documents: [{ canonical: good }, { canonical: late }] },
          { id: "bbbb", flow, state: "acknowledged", documents: [{ canonical: good }] },
        ],
        { "1": invoices, "2": partner },
      );
      expect(ran.status).toBe(1);
      expect(ran.out).toContain("Result: the 2 versions that enabled flows run pass");
      expect(ran.out).toContain("Messages: 3 documents of 2 messages mapped lately");
      expect(ran.out).toMatch(
        /\nFAIL message aaaa \(production, flow Flow 0\), document 2: CANONICAL_INVALID in issueDate: it is "30\/10\/2030", and must be a date/,
      );
      expect(ran.out).not.toContain("FAIL message bbbb");
      expect(ran.out).toContain("Result: 1 message mapped lately would fail on this release");
    });

    it("runs an inbound message from the tree of its EDIFACT file, in every environment", async () => {
      const { mapping, tree } = await order();
      const flows: Flows = { test: [{ direction: "inbound", runs: ["1.2"] }], production: [] };
      const message: Message = {
        id: "cccc",
        environment: "test",
        state: "mapped",
        flow: "test-0",
        documents: [{ edifact: tree, canonical: { not: "read" } }],
      };
      const ran = await recheckMessages("inbound", [message], { "1": mapping }, { flows });
      expect([ran.status, ran.err]).toEqual([0, ""]);
      expect(ran.out).toContain("Messages: 1 documents of 1 messages mapped lately");
      expect(ran.out).not.toContain("Not seen in these messages");
      expect(ran.out).not.toContain("Warning");
      // A mapping that fails on the document, on this engine, is found too.
      const { BGM: _, ...damaged } = tree;
      const failed = await recheckMessages(
        "inbound",
        [{ ...message, documents: [{ edifact: damaged }] }],
        { "1": mapping },
        { flows },
      );
      expect(failed.status).toBe(1);
      expect(failed.out).toMatch(
        /FAIL message cccc \(test, flow Flow 0\), document 1: [A-Z_]+ in /,
      );
    });

    it("reads a canonical document that an ERP file gave without its type", async () => {
      const ordrsp = await mappingOf("csv-to-ordrsp/ordrsp.mapping.yaml");
      const { documentType: _, schemaVersion: __, ...read } = ordrsp.fixtures[0]?.input ?? {};
      const ran = await recheckMessages(
        "outbound",
        [
          { id: "dddd", flow, documents: [{ canonical: read }] },
          { id: "eeee", flow, documents: [{ canonical: { ...read, responseStatus: "maybe" } }] },
        ],
        { "1": ordrsp },
      );
      expect(ran.out).not.toContain("FAIL message dddd");
      expect(ran.out).toMatch(
        /FAIL message eeee \(.+\), document 1: CANONICAL_INVALID in responseStatus/,
      );
    });

    it("says what it left out, and that it checked no message", async () => {
      const { mapping, tree } = await order();
      const input = { edifact: tree };
      const flows: Flows = {
        production: [
          { direction: "inbound", runs: ["1.2"] },
          { direction: "inbound", runs: ["1.2"], enabled: false },
        ],
      };
      const ran = await recheckMessages(
        "inbound",
        [
          { id: "ffff", flow: "production-1", documents: [input] },
          { id: "gggg", flow, documents: [{ ...input, gone: true }, { canonical: {} }] },
          { id: "hhhh", flow, documents: [input], gone: true },
        ],
        { "1": mapping },
        { flows },
      );
      expect([ran.status, ran.err]).toEqual([0, ""]);
      expect(ran.out).toContain("Messages: 0 documents of 1 messages");
      expect(ran.out).toContain(
        "Left out: 1 messages whose flow is disabled, gone, or runs a draft.",
      );
      expect(ran.out).toContain(
        "Left out: 3 documents or messages that the instance no longer keeps.",
      );
      expect(ran.out).toContain("Warning: no message could be checked");
    });

    it("runs a message through what its flow runs now, and names the flows it saw none of", async () => {
      // Mapped by version 1 at the time: the flow runs 2 since, which takes what 1 refused.
      const { mapping, tree } = await order();
      const flows: Flows = {
        production: [
          { direction: "inbound", runs: ["1.2"] },
          { direction: "inbound", runs: ["1.2"] },
        ],
      };
      const ran = await recheckMessages(
        "inbound",
        [{ id: "iiii", flow, documents: [{ edifact: tree }] }],
        { "1": mapping },
        { flows },
      );
      expect(ran.status).toBe(0);
      expect(ran.out).toContain("Messages: 1 documents of 1 messages");
      expect(ran.out).toContain(
        "Not seen in these messages: flow production-1 (production, Flow 1), checked on its fixtures only.",
      );
    });

    it("counts a message that moves between two lists once, and reads 100 of its documents", async () => {
      const { mapping, tree } = await order();
      const documents = Array.from({ length: 103 }, () => ({ edifact: tree }));
      // In the three lists of the two environments, which the instance of this test answers alike.
      const ran = await recheckMessages(
        "inbound",
        [{ id: "jjjj", state: "moving", flow, documents }],
        { "1": mapping },
        { args: ["--timeout", "20000"] },
      );
      expect(ran.out).toContain("Messages: 100 documents of 1 messages");
      expect(ran.out).toContain("Left out: 3 documents beyond the first 100 of their message.");
    });

    it("gives a large document the time its size asks for, as the translator does", {
      timeout: 30_000,
    }, async () => {
      const { mapping, tree } = await order();
      // It only ends on the fixtures, which are not padded.
      const endless = "($f := function($n){ $f($n) }; $f(1))";
      const fields = { ...mapping.fields, note: { expression: `$exists(pad) ? ${endless}` } };
      // 2 MiB, in strings that an expression may read.
      const pad = Array.from({ length: 256 }, () => "x".repeat(8189));
      const ran = await recheckMessages(
        "inbound",
        [
          { id: "kkkk", flow, documents: [{ edifact: { ...tree, pad: ["x"] } }] },
          { id: "llll", flow, documents: [{ edifact: { ...tree, pad } }] },
        ],
        { "1": { ...mapping, fields } },
        { args: ["--timeout", "500"] },
      );
      expect(ran.status).toBe(1);
      const given = (id: string) =>
        Number(new RegExp(`message ${id} .*longer than ([0-9]+) ms`).exec(ran.out)?.[1]);
      expect(given("kkkk")).toBe(500);
      // And the order itself, which is a few thousand characters.
      expect(given("llll")).toBeGreaterThan(1000);
      expect(given("llll")).toBeLessThan(1010);
    });

    it("gives the acknowledgements no place among the messages it checks (audit)", async () => {
      const { mapping, tree } = await order();
      const contrls = ["c1", "c2", "c3"].map((id): Message => ({ id, flow: null, documents: [] }));
      const mapped = ["m1", "m2", "m3"].map(
        (id): Message => ({ id, flow, documents: [{ edifact: tree }] }),
      );
      const ran = await recheckMessages(
        "inbound",
        [...contrls, ...mapped],
        { "1": mapping },
        { args: ["--messages", "2"] },
      );
      expect(ran.status).toBe(0);
      expect(ran.out).toContain("Messages: 2 documents of 2 messages");
      expect(ran.out).not.toContain("Left out");
      expect(ran.calls).not.toContain("/api/messages/m3/history");
    });

    it("names the message whose file is damaged, and the flow whose chain gives no canonical document", async () => {
      const ordrsp = await mappingOf("csv-to-ordrsp/ordrsp.mapping.yaml");
      const flows: Flows = {
        production: [{ runs: ["1.2"] }, { direction: "inbound", runs: ["1.2"] }],
      };
      const ran = await recheckMessages(
        "outbound",
        [
          { id: "kkkk", flow, documents: [{ canonical: NOT_JSON }] },
          { id: "llll", flow: "production-1", documents: [{ edifact: {} }] },
        ],
        { "1": ordrsp },
        { flows },
      );
      expect(ran.status).toBe(1);
      expect(ran.out).toMatch(
        /FAIL message kkkk \(.+\), document 1: the document the instance keeps is not JSON/,
      );
      expect(ran.out).toMatch(
        /FAIL message llll \(production, flow Flow 1\): FLOW_NOT_CONFIGURED: mapping ".+" is outbound, and number 1 of an inbound flow gives the canonical document/,
      );
      expect(ran.out).toContain("Result: 2 messages mapped lately would fail");
    });

    it("goes at the pace of an instance that asks to wait, message by message", async () => {
      const { mapping, tree } = await order();
      const { fetch, calls } = await instance(
        { "1": [{ status: "promoted", document: mapping }] },
        { production: [{ direction: "inbound", runs: ["1.1"] }] },
        [{ id: "mmmm", flow, documents: [{ edifact: tree }] }],
      );
      let asked = 0;
      const ran = await cli(["recheck", "--api", "https://edi.example.test/api"], {
        env: { LIBREDI_API_TOKEN: TOKEN },
        // One call in two is one too many.
        fetch: (async (...args: Parameters<typeof globalThis.fetch>) =>
          ++asked % 2 === 1
            ? new Response("{}", { status: 429 })
            : fetch(...args)) as typeof globalThis.fetch,
        wait: async () => {},
      });
      expect([ran.status, ran.err]).toEqual([0, ""]);
      expect(ran.out).toContain("Messages: 1 documents of 1 messages");
      expect(calls).toContain("/api/messages/mmmm/history");
    });

    it("leaves the messages alone with --messages 0, and takes at most a page", async () => {
      const { mapping } = await order();
      const only = (...args: string[]) =>
        recheckMessages("inbound", [], { "1": mapping }, { args });
      const ran = await only("--messages", "0");
      expect(ran.status).toBe(0);
      expect(ran.out).not.toContain("Messages:");
      expect(ran.out).toContain("Warning: no message was checked (--messages 0)");
      expect(ran.calls).not.toContain("/api/messages");
      for (const wrong of ["101", "-1", "ten", "1.5", "007"]) {
        expect([wrong, (await only(`--messages=${wrong}`)).status]).toEqual([wrong, 2]);
      }
    });
  });
});
