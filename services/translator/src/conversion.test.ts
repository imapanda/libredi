import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FilesystemArchive, sha256Of } from "@libredi/archive";
import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
import { createMappingPool, type MappingPool } from "@libredi/mapping/pool";
import Ajv2020 from "ajv/dist/2020.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { createServer } from "./server.ts";

/*
 * The translator converts the reference flows of examples/flows as libredi convert does, with the
 * files in an archive, and every response follows contracts/openapi/translator.yaml.
 */

const root = fileURLToPath(new URL("../../../", import.meta.url));
const flows = `${root}examples/flows/`;
const yaml = async (path: string) => parse(await readFile(path, "utf8")) as Record<string, unknown>;

const contract = parse(await readFile(`${root}contracts/openapi/translator.yaml`, "utf8")) as {
  components: { schemas: Record<string, unknown> };
};
// The schemas of the contract, with their references resolved within it.
const ajv = new Ajv2020({ strict: false });
ajv.addSchema(
  JSON.parse(
    JSON.stringify({ $id: "translator", $defs: contract.components.schemas }).replaceAll(
      "#/components/schemas/",
      "translator#/$defs/",
    ),
  ),
);
const follows = (schema: string, body: unknown) => {
  const validate = ajv.getSchema(`translator#/$defs/${schema}`);
  expect(validate?.(body), JSON.stringify(validate?.errors)).toBe(true);
};

/** A ConversionRequest for a flow folder of examples/, with its documents. */
async function requestFor(
  folder: string,
  input: { name: string; sha256: string }[],
  extra: object = {},
) {
  const flow = await yaml(`${flows}${folder}/flow.yaml`);
  const mappings = await Promise.all(
    (flow["mappings"] as string[]).map(async (name) => ({
      name,
      document: await yaml(`${flows}${folder}/${name}`),
    })),
  );
  const format = {
    name: flow["format"] as string,
    document: await yaml(`${flows}${folder}/${flow["format"] as string}`),
  };
  const definition = Object.fromEntries(
    ["name", "message", "envelope"]
      .filter((key) => flow[key] !== undefined)
      .map((key) => [key, flow[key]]),
  );
  return { flow: definition, mappings, format, input, ...extra };
}

describe("the translator", () => {
  let folder: string;
  let archive: FilesystemArchive;
  let pool: MappingPool;
  let base = "";
  const server = createServer();
  let configured: ReturnType<typeof createServer>;

  const post = async (body: unknown, url = base) => {
    const response = await fetch(`${url}/v1/conversions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    return {
      status: response.status,
      type: response.headers.get("content-type"),
      body: (await response.json()) as Record<string, unknown>,
    };
  };
  const store = async (path: string) => {
    const bytes = await readFile(path);
    return (await archive.put(bytes)).sha256;
  };

  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), "libredi-translator-"));
    archive = new FilesystemArchive(folder);
    pool = createMappingPool({ size: 1 });
    configured = createServer({
      archive,
      registries: corpusRegistries,
      pool,
      maxBodyBytes: 256 * 1024,
    });
    await new Promise<void>((resolve) => configured.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(configured.address() as AddressInfo).port}`;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  });
  afterAll(async () => {
    for (const s of [configured, server]) {
      await new Promise<void>((resolve) => {
        s.close(() => resolve());
        s.closeAllConnections();
      });
    }
    await pool.close();
    await rm(folder, { recursive: true, force: true });
  });

  it("converts an EDIFACT file into the files of the ERP, in the archive", async () => {
    const input = await store(`${flows}orders-to-csv/fixtures/po-0100.edi`);
    const { status, body } = await post(
      await requestFor("orders-to-csv", [{ name: "po-0100.edi", sha256: input }]),
    );
    expect(status).toBe(200);
    follows("ConversionResult", body);
    const [file] = body["files"] as { name: string; sha256: string; size: number }[];
    const expected = await readFile(`${flows}orders-to-csv/fixtures/po-0100.orders.csv`);
    expect(file).toEqual({ name: "orders.csv", sha256: sha256Of(expected), size: expected.length });
    expect(Buffer.from(await archive.get(file?.sha256 as string))).toEqual(expected);
  });

  it("converts the files of the ERP into an EDIFACT interchange, and gives the same file again", async () => {
    const input = await store(`${flows}csv-to-ordrsp/fixtures/ors-1000.csv`);
    const request = await requestFor("csv-to-ordrsp", [{ name: "ors-1000.csv", sha256: input }], {
      reference: "IC000900",
      preparedAt: "2030-10-16T09:00",
    });
    const first = await post(request);
    expect(first.status).toBe(200);
    const expected = await readFile(`${flows}csv-to-ordrsp/fixtures/ors-1000.edi`);
    expect(first.body["files"]).toEqual([
      { name: "interchange.edi", sha256: sha256Of(expected), size: expected.length },
    ]);
    expect((await post(request)).body).toEqual(first.body);
  });

  it.each([
    [
      "a flow that does not fit together (flow)",
      async () => ({
        ...(await requestFor("orders-to-csv", [])),
        mappings: [],
        input: [{ name: "x", sha256: "a".repeat(64) }],
      }),
      400,
      undefined,
    ],
    [
      "a mapping that is not one (flow)",
      async () => ({
        ...(await requestFor("orders-to-csv", [{ name: "x", sha256: "a".repeat(64) }])),
        mappings: [{ name: "bad.yaml", document: { name: "x" } }],
      }),
      422,
      "flow",
    ],
    [
      "an input file the archive does not have (input)",
      async () => requestFor("orders-to-csv", [{ name: "missing.edi", sha256: "b".repeat(64) }]),
      422,
      "input",
    ],
    [
      "an EDIFACT file with errors (input)",
      async () =>
        requestFor("orders-to-csv", [
          {
            name: "bad.edi",
            sha256: await store(`${root}samples/edifact/invalid/missing-mandatory-element.edi`),
          },
        ]),
      422,
      "input",
    ],
    [
      "an outbound conversion without its reference",
      async () =>
        requestFor("csv-to-ordrsp", [
          {
            name: "ors-1000.csv",
            sha256: await store(`${flows}csv-to-ordrsp/fixtures/ors-1000.csv`),
          },
        ]),
      400,
      undefined,
    ],
  ])("refuses %s with a Problem", async (_label, request, status, stage) => {
    const response = await post(await request());
    expect(response.status).toBe(status);
    expect(response.type).toMatch(/^application\/problem\+json/);
    follows(stage === undefined ? "Problem" : "ConversionProblem", response.body);
    expect(response.body["stage"]).toBe(stage);
  });

  it("refuses what is not JSON, a request too large, and an unknown route", async () => {
    const notJson = await post("{");
    expect(notJson.status).toBe(400);
    follows("Problem", notJson.body);
    const large = await post({ flow: { name: "x".repeat(300 * 1024) } });
    expect(large.status).toBe(413);
    follows("Problem", large.body);
    const missing = await fetch(`${base}/v2/nothing`);
    expect(missing.status).toBe(404);
  });

  it("answers 503 to a conversion when it has no archive, and /healthz all the same", async () => {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const response = await post({}, url);
    expect(response.status).toBe(503);
    follows("Problem", response.body);
    const health = (await (await fetch(`${url}/healthz`)).json()) as unknown;
    follows("Health", health);
  });
});
