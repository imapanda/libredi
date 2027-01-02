import { appendFile, cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ApiError, type LibrediApi } from "@libredi/api-client";
import { documentSha256 } from "@libredi/mapping/digest";
import { describe, expect, it } from "vitest";
import { type FlowImport, flowCommand, importFlow, readFlowImport } from "./flow-import.ts";

/*
 * `libredi flow import` (#452): a reference flow of examples/flows into the configuration of a
 * test environment, through an api in memory that keeps what the real one keeps.
 */

const example = (name: string) =>
  fileURLToPath(new URL(`../../../examples/flows/${name}/flow.yaml`, import.meta.url));

type Row = Record<string, unknown> & { id: string };

/** The operations the import calls, on lists in memory, as the api answers them. */
function memoryApi(environment = "test") {
  let next = 100;
  const partners: Row[] = [{ id: "1", name: "Sample Retail" }];
  const endpoints: Row[] = [
    { id: "2", name: "erp-orders" },
    { id: "3", name: "partner-drop" },
  ];
  const mappings: Row[] = [];
  const versions = new Map<string, Row[]>();
  const flows: Row[] = [];
  const calls: string[] = [];
  const check = (input: { params: { environment: string } }) => {
    if (input.params.environment !== environment)
      throw new ApiError("There is no environment.", 404);
  };
  const api = {
    listPartners: async (input: { params: { environment: string } }) => {
      check(input);
      return { items: partners };
    },
    listEndpoints: async (input: { params: { environment: string } }) => {
      check(input);
      return { items: endpoints };
    },
    listMappings: async () => ({ items: mappings }),
    createMapping: async (input: { body: { name: string } }) => {
      calls.push(`createMapping ${input.body.name}`);
      const mapping = { id: String(next++), name: input.body.name };
      mappings.push(mapping);
      return mapping;
    },
    // Pages of two, newest first, without the documents, as the api gives them (#581).
    listMappingVersions: async (input: { params: { id: string }; query?: { cursor?: string } }) => {
      const before = Number(input.query?.cursor ?? Number.POSITIVE_INFINITY);
      const older = [...(versions.get(input.params.id) ?? [])]
        .reverse()
        .filter((v) => (v["version"] as number) < before);
      const items = older.slice(0, 2).map(({ document: _document, ...summary }) => summary);
      return {
        items,
        nextCursor: older.length > 2 ? String(items.at(-1)?.["version"]) : null,
      };
    },
    getMappingVersion: async (input: { params: { id: string; version: string } }) => {
      calls.push(`getMappingVersion ${input.params.id} ${input.params.version}`);
      return (versions.get(input.params.id) ?? [])[Number(input.params.version) - 1];
    },
    createMappingVersion: async (input: {
      params: { id: string };
      body: { document: Record<string, unknown> };
    }) => {
      const list = versions.get(input.params.id) ?? [];
      versions.set(input.params.id, list);
      const version = {
        id: input.params.id,
        mappingId: input.params.id,
        version: list.length + 1,
        status: "draft",
        sha256: documentSha256(input.body.document),
        document: JSON.parse(JSON.stringify(input.body.document)),
      };
      list.push(version);
      calls.push(`createMappingVersion ${input.params.id} ${version.version}`);
      return version;
    },
    listFlows: async (input: { params: { environment: string } }) => {
      check(input);
      return { items: flows };
    },
    createFlow: async (input: {
      params: { environment: string };
      body: Record<string, unknown>;
    }) => {
      check(input);
      const flow = { ...input.body, id: String(next++) };
      flows.push(flow);
      calls.push(`createFlow ${flow.id}`);
      return flow;
    },
    updateFlow: async (input: {
      params: { environment: string; id: string };
      body: Record<string, unknown>;
    }) => {
      check(input);
      const flow = flows.find((f) => f.id === input.params.id) as Row;
      Object.assign(flow, input.body);
      calls.push(`updateFlow ${flow.id}`);
      return flow;
    },
  };
  return { api: api as unknown as LibrediApi, flows, versions, calls };
}

describe("a flow file as the api stores it", () => {
  it("keeps the ERP format as a document and the envelope in the settings", async () => {
    const flow = await readFlowImport(example("csv-to-desadv"));
    expect(flow).toMatchObject({
      name: "ERP despatches to the distributor",
      direction: "outbound",
      messageType: "DESADV",
      messageVersion: "D.96A",
      associationCode: "EAN007",
      settings: {
        format: { format: "csv" },
        envelope: { syntax: { identifier: "UNOC", version: 3 }, lineBreak: "lf" },
      },
    });
    expect(flow.mappings.map((m) => m.name)).toHaveLength(2);
    expect(flow.mappings[0]?.document).toHaveProperty("fields");
  });
});

describe("the test indicator of a flow file (#604)", () => {
  it("stays in the file, for libredi convert: the environment says it on the platform", async () => {
    const folder = await mkdtemp(join(tmpdir(), "libredi-indicator-"));
    try {
      await cp(
        fileURLToPath(new URL("../../../examples/flows/csv-to-desadv/", import.meta.url)),
        folder,
        { recursive: true },
      );
      const path = join(folder, "flow.yaml");
      const file = await readFile(path, "utf8");
      const marked = file.replace("envelope:\n", "envelope:\n  test: true\n");
      expect(marked).not.toBe(file);
      await writeFile(path, marked);
      const flow = await readFlowImport(path);
      expect(flow.settings["envelope"]).toHaveProperty("sender");
      expect(flow.settings["envelope"]).not.toHaveProperty("test");
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
});

describe("the partner's rules of a flow file (#711)", () => {
  it("go into the settings of the flow as documents, in their order", async () => {
    const folder = await mkdtemp(join(tmpdir(), "libredi-overrides-"));
    try {
      await cp(
        fileURLToPath(new URL("../../../examples/flows/orders-to-csv/", import.meta.url)),
        folder,
        { recursive: true },
      );
      const path = join(folder, "flow.yaml");
      const directory = { agency: "UN", version: "D", release: "96A" };
      const documents = [
        { schemaVersion: 1, name: "The partner", directory, severity: { UNKNOWN_CODE: "off" } },
        { schemaVersion: 1, directory, dataElements: { "1004": { maxLength: 12 } } },
      ];
      await writeFile(join(folder, "a.json"), JSON.stringify(documents[0]));
      await writeFile(join(folder, "b.json"), JSON.stringify(documents[1]));
      expect((await readFlowImport(path)).settings).not.toHaveProperty("overrides");
      await appendFile(path, "overrides: [a.json, b.json]\n");
      expect((await readFlowImport(path)).settings["overrides"]).toEqual(documents);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
});

describe("the expected parties of a flow file", () => {
  it("go into the settings of the flow, by environment, once the file is checked", async () => {
    const folder = await mkdtemp(join(tmpdir(), "libredi-parties-"));
    try {
      await cp(
        fileURLToPath(new URL("../../../examples/flows/orders-to-csv/", import.meta.url)),
        folder,
        {
          recursive: true,
        },
      );
      await appendFile(
        join(folder, "flow.yaml"),
        "parties:\n  test:\n    - { function: BY, identifiers: ['9520000000011'], agency: '9' }\n",
      );
      const flow = await readFlowImport(join(folder, "flow.yaml"));
      expect(flow.settings["parties"]).toEqual({
        test: [{ function: "BY", identifiers: ["9520000000011"], agency: "9" }],
      });
      // A list the contract does not allow is refused with the file.
      await appendFile(join(folder, "flow.yaml"), "  production: []\n");
      await expect(readFlowImport(join(folder, "flow.yaml"))).rejects.toThrow(/parties/);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
});

describe("libredi flow import", () => {
  const options = { environment: "test", partner: "Sample Retail", destination: "erp-orders" };

  it("creates the mappings, their versions and the flow, then reuses what has not changed", async () => {
    const { api, flows, calls } = memoryApi();
    const flow = await readFlowImport(example("orders-to-csv"));
    const first = await importFlow(api, flow, { ...options, source: "partner-drop" });
    expect(first).toMatchObject({
      flow: { name: "Distributor orders to the ERP", created: true },
      mappings: [{ version: 1, created: true }],
    });
    expect(flows[0]).toMatchObject({
      partnerId: "1",
      direction: "inbound",
      messageType: "ORDERS",
      messageVersion: "D.96A",
      sourceEndpointId: "3",
      destinationEndpointId: "2",
      acknowledgement: "none",
      settings: { format: { format: "csv" } },
      mappings: [{ mappingId: first.mappings[0]?.mappingId, version: 1 }],
    });

    // The same file again: the same version, the same flow, updated.
    const second = await importFlow(api, flow, options);
    expect(second).toMatchObject({
      flow: { id: first.flow.id, created: false },
      mappings: [{ version: 1, created: false }],
    });
    expect(calls.filter((call) => call.startsWith("create"))).toHaveLength(3);

    // A changed mapping: a new version, which the flow now chains.
    const changed: FlowImport = {
      ...flow,
      mappings: flow.mappings.map((m) => ({
        ...m,
        document: { ...m.document, description: "a new revision" },
      })),
    };
    const third = await importFlow(api, changed, {
      ...options,
      acknowledgements: "partner-drop",
    });
    expect(third.mappings).toMatchObject([{ version: 2, created: true }]);
    expect(flows).toHaveLength(1);
    expect(flows[0]).toMatchObject({
      mappings: [{ version: 2 }],
      acknowledgement: "contrl",
      settings: { acknowledgements: { endpoint: "partner-drop" } },
    });
  });

  it("keeps the settings that a flow file cannot hold, and only those", async () => {
    const { api, flows } = memoryApi();
    const flow = await readFlowImport(example("orders-to-csv"));
    const answering = { ...options, acknowledgements: "partner-drop" };
    expect((await importFlow(api, flow, answering)).kept).toEqual([]);
    // Set through the api since: how the files are named, and a partner that marks all as a test.
    const row = flows[0] as Row;
    row["settings"] = {
      ...(row["settings"] as Record<string, unknown>),
      acceptTests: true,
      fileNames: "as-configured",
      acknowledgements: { endpoint: "erp-orders", fileNames: "per-message" },
      parties: { test: { BY: "9999999999994" } },
    };
    expect((await importFlow(api, flow, answering)).kept).toEqual(["acceptTests", "fileNames"]);
    expect(row["settings"]).toEqual({
      ...flow.settings,
      acceptTests: true,
      fileNames: "as-configured",
      acknowledgements: { endpoint: "partner-drop", fileNames: "per-message" },
    });
    // Without the option, the flow answers no more.
    await importFlow(api, flow, options);
    expect(row["settings"]).not.toHaveProperty("acknowledgements");
  });

  it("makes a new version of a mapping whose fields only moved, as they give its output order (#533)", async () => {
    const { api } = memoryApi();
    const flow = await readFlowImport(example("orders-to-csv"));
    expect((await importFlow(api, flow, options)).mappings).toMatchObject([{ version: 1 }]);
    const moved: FlowImport = {
      ...flow,
      mappings: flow.mappings.map((m) => {
        const fields = m.document["fields"] as Record<string, unknown>;
        const reversed = Object.fromEntries(Object.entries(fields).reverse());
        return { ...m, document: { ...m.document, fields: reversed } };
      }),
    };
    expect((await importFlow(api, moved, options)).mappings).toMatchObject([
      { version: 2, created: true },
    ]);
    // The first file again: its version, still there, is reused.
    expect((await importFlow(api, flow, options)).mappings).toMatchObject([
      { version: 1, created: false },
    ]);
  });

  it("finds a version of an earlier page, and reads no document of another one (#581)", async () => {
    const { api, calls } = memoryApi();
    const flow = await readFlowImport(example("orders-to-csv"));
    const first = await importFlow(api, flow, options);
    for (const revision of ["a", "b", "c", "d"]) {
      await importFlow(
        api,
        {
          ...flow,
          mappings: flow.mappings.map((m) => ({
            ...m,
            document: { ...m.document, description: revision },
          })),
        },
        options,
      );
    }
    calls.length = 0;
    expect((await importFlow(api, flow, options)).mappings).toMatchObject([
      { version: 1, created: false },
    ]);
    expect(calls.filter((call) => call.startsWith("getMappingVersion"))).toEqual([
      `getMappingVersion ${first.mappings[0]?.mappingId} 1`,
    ]);
  });

  it("refuses a partner or an endpoint the environment does not have", async () => {
    const { api } = memoryApi();
    const flow = await readFlowImport(example("orders-to-csv"));
    await expect(importFlow(api, flow, { ...options, partner: "Nobody" })).rejects.toThrow(
      'test has no partner "Nobody": create it first',
    );
    await expect(importFlow(api, flow, { ...options, destination: "nowhere" })).rejects.toThrow(
      'test has no endpoint "nowhere" (--destination)',
    );
  });

  it("runs from the command line with the token of the environment", async () => {
    const { api, flows } = memoryApi();
    const out: string[] = [];
    const err: string[] = [];
    const context = {
      env: { LIBREDI_API_TOKEN: "libredi_test_token" },
      stdout: (text: string) => {
        out.push(text);
      },
      stderr: (text: string) => {
        err.push(text);
      },
    };
    const given: { baseUrl: string; token: string }[] = [];
    const client = (options: { baseUrl: string; token: string }) => {
      given.push(options);
      return api;
    };
    const args = [
      "import",
      example("orders-to-csv"),
      "--api",
      "http://localhost:8080/",
      "--partner",
      "Sample Retail",
      "--destination",
      "erp-orders",
    ];
    expect(await flowCommand(args, context, client)).toBe(0);
    expect(given).toEqual([{ baseUrl: "http://localhost:8080", token: "libredi_test_token" }]);
    expect(out.join("")).toContain('"Distributor orders to the ERP" created in test.');
    expect(flows).toHaveLength(1);

    expect(await flowCommand(["import", example("orders-to-csv")], context, client)).toBe(2);
    expect(err.join("")).toContain("--api, --partner, --destination is needed");
    expect(await flowCommand(args, { ...context, env: {} }, client)).toBe(2);
    expect(
      await flowCommand([...args.slice(0, 1), "missing.yaml", ...args.slice(2)], context, client),
    ).toBe(3);
    expect(await flowCommand([...args, "--environment", "production"], context, client)).toBe(1);
    expect(err.join("")).toContain("the api refused it: There is no environment.");

    // The token goes over https, or to this machine; nothing was asked of that address.
    const before = given.length;
    const elsewhere = args.with(3, "http://edi.example.com/api");
    expect(await flowCommand(elsewhere, context, client)).toBe(2);
    expect(err.join("")).toContain("--api must be https");
    expect(given).toHaveLength(before);
    expect(await flowCommand([...elsewhere, "--allow-http"], context, client)).toBe(0);
  });

  it("shows nothing of what the api answers that could act on the terminal", async () => {
    const { api } = memoryApi();
    const out: string[] = [];
    const context = {
      env: { LIBREDI_API_TOKEN: "libredi_test_token" },
      stdout: (text: string) => {
        out.push(text);
      },
      stderr: (text: string) => {
        out.push(text);
      },
    };
    const hostile = "\u001b[2J\u202egnp";
    const args = ["import", example("orders-to-csv"), "--api", "http://localhost:8080"];
    const named = { ...api, listPartners: async () => Promise.reject(new Error(hostile)) };
    expect(
      await flowCommand([...args, "--partner", "x", "--destination", "y"], context, () => named),
    ).not.toBe(0);
    await flowCommand([`${hostile}`], context);
    await flowCommand([...args, `--${hostile}`], context);
    for (const acts of ["\u001b", "\u202e"]) expect(out.join("")).not.toContain(acts);
    expect(out.join("")).toContain("?[2J?gnp");
  });

  it("says that the api cannot answer now, and goes on from there when it is run again", async () => {
    const { api, flows, calls } = memoryApi();
    const err: string[] = [];
    const context = {
      env: { LIBREDI_API_TOKEN: "libredi_test_token" },
      stdout: () => undefined,
      stderr: (text: string) => {
        err.push(text);
      },
    };
    // The api stops answering between the first write and the last.
    const failures = [new ApiError("answered 503: The database cannot be used now", 503)];
    const broken = {
      ...api,
      createFlow: async (...input: Parameters<LibrediApi["createFlow"]>) => {
        const failure = failures.pop();
        if (failure !== undefined) throw failure;
        return api.createFlow(...input);
      },
    } as LibrediApi;
    const args = ["import", example("orders-to-csv"), "--api", "http://localhost:8080"];
    const names = ["--partner", "Sample Retail", "--destination", "erp-orders"];
    expect(await flowCommand([...args, ...names], context, () => broken)).toBe(4);
    expect(err.join("")).toContain("the api cannot take it now");
    expect(err.join("")).not.toContain("refused");
    expect(flows).toHaveLength(0);
    expect(await flowCommand([...args, ...names], context, () => broken)).toBe(0);
    expect(flows).toHaveLength(1);
    expect(calls.filter((call) => call.startsWith("createMapping"))).toHaveLength(2);
  });
});
