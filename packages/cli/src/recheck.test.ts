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

/** A message of the instance: the versions that mapped it, and its documents, kept or not. */
interface Message {
  readonly id: string;
  readonly environment?: string;
  readonly state?: string;
  readonly direction?: "inbound" | "outbound";
  /** Null for an acknowledgement, which no mapping reads. */
  readonly mappedBy: readonly (readonly [mapping: string, version: number])[] | null;
  /** Retention removed it between the list and its history. */
  readonly gone?: true;
  readonly documents: readonly { edifact?: unknown; canonical?: unknown; gone?: true }[];
}

/** An instance's api that stores two mappings: the versions are as given, by mapping id. */
async function instance(
  versions: Record<string, { status: string; document: unknown }[]>,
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
    if (url.pathname === "/api/environments") {
      return json(200, { items: [{ name: "test" }, { name: "production" }] });
    }
    if (url.pathname === "/api/messages") {
      const [environment, state] = ["environment", "state"].map((n) => url.searchParams.get(n));
      const items = messages
        .filter((m) => m.state === "moving" || (m.environment ?? "production") === environment)
        .filter((m) => m.state === "moving" || (m.state ?? "delivered") === state)
        .map((m) => ({ id: m.id, direction: m.direction ?? "outbound" }))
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
        processedWith: found.mappedBy && {
          mappings: found.mappedBy.map(([mappingId, version]) => ({ mappingId, version })),
        },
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
      "/api/mappings/2/versions",
      "/api/environments",
      ...Array.from({ length: 6 }, () => "/api/messages"),
    ]);
  });

  describe("the messages mapped lately (#638)", () => {
    const flows = new URL("../../../examples/flows/", import.meta.url);
    const mappingOf = async (path: string) =>
      parse(await readFile(new URL(path, flows), "utf8")) as {
        fixtures: { input: Record<string, unknown> }[];
      };
    const recheck = async (
      messages: Message[],
      documents: Record<string, unknown>,
      ...args: string[]
    ) => {
      const { fetch, calls } = await instance(
        Object.fromEntries(
          Object.entries(documents).map(([id, document]) => [
            id,
            [
              { status: "retired", document },
              { status: "promoted", document },
            ],
          ]),
        ),
        messages,
      );
      const ran = await cli(["recheck", "--api", "https://edi.example.test/api", ...args], {
        env: { LIBREDI_API_TOKEN: TOKEN },
        fetch,
      });
      return { ...ran, calls };
    };

    it("finds the message whose canonical document this release refuses, which no fixture shows", async () => {
      const invoices = await mappingOf("csv-to-invoic/customer-invoice.mapping.yaml");
      const partner = await mappingOf("csv-to-invoic/invoic.mapping.yaml");
      const good = invoices.fixtures[0]?.input as Record<string, Record<string, unknown>>;
      const late = { ...good, header: { ...good["header"], invoiceDate: "30/10/2030" } };
      const mappedBy = [
        ["1", 2],
        ["2", 2],
      ] as const;
      const ran = await recheck(
        [
          { id: "aaaa", mappedBy, documents: [{ canonical: good }, { canonical: late }] },
          { id: "bbbb", mappedBy, state: "acknowledged", documents: [{ canonical: good }] },
        ],
        { "1": invoices, "2": partner },
      );
      expect(ran.status).toBe(1);
      expect(ran.out).toContain("Result: the fixtures of every promoted and retired version pass");
      expect(ran.out).toContain("Messages: 3 documents of 2 messages mapped lately");
      expect(ran.out).toMatch(
        /\nFAIL message aaaa \(production\), document 2: CANONICAL_INVALID in issueDate: it is "30\/10\/2030", and must be a date/,
      );
      expect(ran.out).not.toContain("FAIL message bbbb");
      expect(ran.out).toContain("Result: 1 messages mapped lately would fail on this release");
    });

    it("runs an inbound message from the tree of its EDIFACT file, and passes a valid one", async () => {
      const orders = await mappingOf("orders-to-csv/orders.mapping.yaml");
      const tree = orders.fixtures[0]?.input;
      const message: Message = {
        id: "cccc",
        environment: "test",
        state: "mapped",
        direction: "inbound",
        mappedBy: [["1", 2]],
        documents: [{ edifact: tree, canonical: { not: "read" } }],
      };
      const ran = await recheck([message], { "1": orders });
      expect([ran.status, ran.err]).toEqual([0, ""]);
      expect(ran.out).toContain("Messages: 1 documents of 1 messages mapped lately");
      expect(ran.out).not.toContain("Not seen in these messages");
      // A mapping that fails on the document, on this engine, is found too.
      const { BGM: _, ...damaged } = tree as Record<string, unknown>;
      const failed = await recheck([{ ...message, documents: [{ edifact: damaged }] }], {
        "1": orders,
      });
      expect(failed.status).toBe(1);
      expect(failed.out).toMatch(/FAIL message cccc \(test\), document 1: [A-Z_]+ in /);
    });

    it("reads a canonical document that an ERP file gave without its type", async () => {
      const ordrsp = await mappingOf("csv-to-ordrsp/ordrsp.mapping.yaml");
      const { documentType: _, schemaVersion: __, ...read } = ordrsp.fixtures[0]?.input ?? {};
      const ran = await recheck(
        [
          { id: "dddd", mappedBy: [["1", 2]], documents: [{ canonical: read }] },
          {
            id: "eeee",
            mappedBy: [["1", 2]],
            documents: [{ canonical: { ...read, responseStatus: "maybe" } }],
          },
        ],
        { "1": ordrsp },
      );
      expect(ran.out).not.toContain("FAIL message dddd");
      expect(ran.out).toContain(
        "FAIL message eeee (production), document 1: CANONICAL_INVALID in responseStatus",
      );
    });

    it("says what it left out, and that it checked no message", async () => {
      const orders = await mappingOf("orders-to-csv/orders.mapping.yaml");
      const input = { edifact: orders.fixtures[0]?.input };
      const inbound = { direction: "inbound", mappedBy: [["1", 2]] } as const;
      const ran = await recheck(
        [
          { ...inbound, id: "ffff", mappedBy: [["9", 1]], documents: [input] },
          { ...inbound, id: "gggg", documents: [{ ...input, gone: true }, { canonical: {} }] },
          { ...inbound, id: "hhhh", documents: [input], gone: true },
        ],
        { "1": orders, "2": orders },
      );
      expect([ran.status, ran.err]).toEqual([0, ""]);
      expect(ran.out).toContain("Messages: 0 documents of 1 messages");
      expect(ran.out).toContain("Left out: 1 messages whose mappings have no promoted version.");
      expect(ran.out).toContain(
        "Left out: 3 documents or messages that the instance no longer keeps.",
      );
      expect(ran.out).toMatch(/Not seen in these messages: mapping 2 version 2 \(.+\), checked on/);
      expect(ran.out).toContain("Warning: no message could be checked");
    });

    it("runs a message of a replaced version through the promoted one: a corrected mapping passes", async () => {
      const orders = await mappingOf("orders-to-csv/orders.mapping.yaml");
      const message: Message = {
        id: "iiii",
        direction: "inbound",
        // The retired version: the promoted one is 2.
        mappedBy: [["1", 1]],
        documents: [{ edifact: orders.fixtures[0]?.input }],
      };
      const ran = await recheck([message], { "1": orders });
      expect(ran.status).toBe(0);
      expect(ran.out).toContain("Messages: 1 documents of 1 messages");
      expect(ran.out).not.toContain("Warning");
    });

    it("counts a message that moves between two lists once, and reads 100 of its documents", async () => {
      const orders = await mappingOf("orders-to-csv/orders.mapping.yaml");
      const document = { edifact: orders.fixtures[0]?.input };
      const ran = await recheck(
        [
          {
            id: "jjjj",
            state: "moving",
            direction: "inbound",
            mappedBy: [["1", 2]],
            documents: Array.from({ length: 103 }, () => document),
          },
        ],
        { "1": orders },
        "--timeout",
        "20000",
      );
      // In the three lists of the two environments, which the instance of this test answers alike.
      expect(ran.out).toContain("Messages: 100 documents of 1 messages");
      expect(ran.out).toContain("Left out: 3 documents beyond the first 100 of their message.");
    });

    it("gives the acknowledgements no place among the messages it checks (audit)", async () => {
      const orders = await mappingOf("orders-to-csv/orders.mapping.yaml");
      const input = { edifact: orders.fixtures[0]?.input };
      const contrls = ["c1", "c2", "c3"].map(
        (id): Message => ({ id, mappedBy: null, documents: [] }),
      );
      const mapped = ["m1", "m2", "m3"].map(
        (id): Message => ({ id, direction: "inbound", mappedBy: [["1", 2]], documents: [input] }),
      );
      const ran = await recheck([...contrls, ...mapped], { "1": orders }, "--messages", "2");
      expect(ran.status).toBe(0);
      expect(ran.out).toContain("Messages: 2 documents of 2 messages");
      expect(ran.out).not.toContain("Left out");
      expect(ran.calls).not.toContain("/api/messages/m3/history");
    });

    it("names the message whose file is damaged, and the chain that gives no canonical document", async () => {
      const ordrsp = await mappingOf("csv-to-ordrsp/ordrsp.mapping.yaml");
      const mappedBy = [["1", 2]] as const;
      const ran = await recheck(
        [
          { id: "kkkk", mappedBy, documents: [{ canonical: NOT_JSON }] },
          { id: "llll", mappedBy, direction: "inbound", documents: [{ edifact: {} }] },
        ],
        { "1": ordrsp },
      );
      expect(ran.status).toBe(1);
      expect(ran.out).toContain(
        "FAIL message kkkk (production), document 1: the document the instance keeps is not JSON",
      );
      expect(ran.out).toMatch(
        /FAIL message llll \(production\): FLOW_NOT_CONFIGURED: mapping ".+" is outbound, and number 1 of an inbound flow gives the canonical document/,
      );
      expect(ran.out).toContain("Result: 2 messages mapped lately would fail");
    });

    it("leaves the messages alone with --messages 0, and takes at most a page", async () => {
      const orders = await mappingOf("orders-to-csv/orders.mapping.yaml");
      const ran = await recheck([], { "1": orders }, "--messages", "0");
      expect(ran.status).toBe(0);
      expect(ran.out).not.toContain("Messages:");
      expect(ran.out).toContain("Warning: no message was checked (--messages 0)");
      expect(ran.calls).not.toContain("/api/messages");
      for (const wrong of ["101", "-1", "ten", "1.5", "007"]) {
        const refused = await recheck([], { "1": orders }, `--messages=${wrong}`);
        expect([wrong, refused.status]).toEqual([wrong, 2]);
      }
    });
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
      /FIXTURE_INVALID: input\.colour: it is not a property a canonical order has there/,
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
