import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createApiClient } from "@libredi/api-client";
import { importFlow, readFlowImport } from "@libredi/cli/flow-import";
import { corpusRegistryFolder } from "@libredi/cli/testing";
import { createServer, Drafts, Folders } from "@libredi/mcp-local";
import { type RunningService, startService } from "@libredi/service-kit";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ApiServer, createApiServer, SERVICE } from "./server.ts";

/*
 * M6, end to end (docs/partner-onboarding.md, "From a specification to a flow in test"): from a
 * partner's specification and two samples, all invented (examples/onboarding/fictitious-grocer),
 * an assistant drafts a mapping and a flow through the tools of the local MCP server; the draft is
 * imported into the test environment of a running api with `libredi flow import`, and the gate of
 * the promotion passes: the flow is ready for a person to promote. Nothing is promoted here.
 */

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const example = `${repo}examples/onboarding/fictitious-grocer/`;
const ADMIN_TOKEN = `libredi_0123456789abcdef_${"o".repeat(43)}`;

let work: string;
let draftsFolder: string;
let registries: Awaited<ReturnType<typeof corpusRegistryFolder>>;
let mcp: Client;
let api: ApiServer;
let running: RunningService;

/** A tool's answer as text; fails the test when the tool answers an error. */
async function call(name: string, args: Record<string, unknown>): Promise<string> {
  const answer = await mcp.callTool({ name, arguments: args });
  const text = (answer.content as { type: string; text: string }[])
    .map((part) => part.text)
    .join("\n");
  if (answer.isError === true) throw new Error(`${name}: ${text}`);
  return text;
}

beforeAll(async () => {
  // The user's work folder: the partner's guide, its samples, and the ERP's format in use.
  work = await mkdtemp(join(tmpdir(), "libredi-onboarding-"));
  await cp(join(example, "specification.txt"), join(work, "grocer", "specification.txt"));
  await cp(join(example, "samples"), join(work, "grocer", "samples"), { recursive: true });
  await cp(
    `${repo}examples/flows/orders-to-csv/orders.csv.yaml`,
    join(work, "erp", "orders.csv.yaml"),
  );
  draftsFolder = await mkdtemp(join(tmpdir(), "libredi-drafts-"));
  registries = await corpusRegistryFolder();
  const folders = await Folders.open([work, registries.folder], work);
  const drafts = await Drafts.open(draftsFolder, work);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer(folders, "0.0.0", { drafts }).connect(serverSide);
  mcp = new Client({ name: "onboarding-test", version: "0.0.0" });
  await mcp.connect(clientSide);

  // A running api, in memory, with its admin token.
  api = await createApiServer({ LIBREDI_ADMIN_TOKEN: ADMIN_TOKEN }, false);
  running = await startService({
    service: SERVICE,
    createServer: () => api.server,
    onClose: () => api.close(),
    port: 0,
    host: "127.0.0.1",
  });
}, 60_000);

afterAll(async () => {
  await mcp?.close();
  await running?.close();
  await registries?.remove();
  for (const folder of [work, draftsFolder]) {
    if (folder) await rm(folder, { recursive: true, force: true });
  }
});

describe("from a partner's specification to a flow in test, ready for a person to promote", () => {
  it("drafts the mapping and the flow through the MCP tools, imports them into test, and passes the gate", async () => {
    // 1. The guide and the samples, taken in privately.
    const taken = await call("ingest_specification", {
      path: join(work, "grocer", "specification.txt"),
      name: "fictitious-grocer",
    });
    expect(taken).toContain("Taken in: 3 pages");
    const specification = /path "([^"]+)"/.exec(taken)?.[1] as string;
    const cited = /specRef\.source "([^"]+)"/.exec(taken)?.[1];
    expect(cited).toBe("fictitious-grocer.txt");
    expect(
      await call("ingest_samples", {
        paths: ["grocer/samples/order-1001.edi", "grocer/samples/order-1002.edi"],
        name: "fictitious-grocer",
      }),
    ).toContain("2 samples");
    const samples = ["order-1001.edi", "order-1002.edi"].map(
      (file) => `${draftsFolder}/sources/fictitious-grocer/samples/${file}`,
    );

    // 2. What the assistant reads, and checks.
    expect(await call("read_specification", { path: specification })).toContain(
      "DTM  Qualifier 2: the requested delivery date",
    );
    for (const sample of samples) {
      expect(
        await call("validate_edifact", { path: sample, registries: [registries.folder] }),
      ).toContain("Result: valid (1 interchange, 1 message, 0 errors, 0 warnings).");
    }

    // 3. The draft it writes from them (here, the one of the example), and its fixtures.
    const drafted = await call("draft_mapping", {
      name: "fictitious-grocer",
      specification,
      content: await readFile(join(example, "draft", "mapping.yaml"), "utf8"),
    });
    expect(drafted).toContain("No field of low confidence.");
    expect(drafted).toContain("Its fixtures pass.");
    expect(await call("run_draft_fixtures", { name: "fictitious-grocer" })).toMatch(
      /^2 fixtures pass, 0 fail/,
    );

    // 4. The flow around it: the ERP's format in use, the samples converted through it.
    const flow = await call("draft_flow", {
      name: "fictitious-grocer",
      title: "Fictitious grocer orders to the ERP",
      format: "erp/orders.csv.yaml",
      samples,
      registries: [registries.folder],
    });
    expect(flow).toContain("2 of 2 samples converted");
    expect(flow).toContain("Neither the import nor the promotion is a tool");
    const draft = join(draftsFolder, "fictitious-grocer");
    expect(await readFile(join(draft, "converted", "2-order-1002.edi.out"), "utf8")).toContain(
      "L;1;9520000010041;;SAMPLE CHEESE BY WEIGHT;12,5;KGM;14,20",
    );
    expect(await readFile(join(draft, "REVIEW.md"), "utf8")).toMatch(/## Flow[\s\S]*## Fixtures/);

    // The mapping drafted again: the review says the flow must be drafted again too, until it is.
    await call("draft_mapping", {
      name: "fictitious-grocer",
      specification,
      content: await readFile(join(example, "draft", "mapping.yaml"), "utf8"),
      replace: true,
    });
    expect(await readFile(join(draft, "REVIEW.md"), "utf8")).toContain("run draft_flow again");
    await call("draft_flow", {
      name: "fictitious-grocer",
      title: "Fictitious grocer orders to the ERP",
      format: "erp/orders.csv.yaml",
      samples,
      registries: [registries.folder],
    });
    expect(await readFile(join(draft, "REVIEW.md"), "utf8")).not.toContain("run draft_flow again");

    // 5. A person imports the draft into test, where the partner and the endpoints are.
    const client = createApiClient({
      baseUrl: `http://127.0.0.1:${running.port}`,
      token: ADMIN_TOKEN,
    });
    for (const environment of ["test", "production"]) {
      const params = { environment };
      await client.createPartner({
        params,
        body: {
          name: "Fictitious Grocer",
          identifiers: [{ scheme: "gln", qualifier: "14", value: "9520000000059" }],
        },
      });
      await client.createEndpoint({ params, body: { name: "grocer-sftp", kind: "sftp-folder" } });
      await client.createEndpoint({ params, body: { name: "erp-orders", kind: "local-folder" } });
    }
    const imported = await importFlow(client, await readFlowImport(join(draft, "flow.yaml")), {
      environment: "test",
      partner: "Fictitious Grocer",
      source: "grocer-sftp",
      destination: "erp-orders",
    });
    expect(imported.flow).toMatchObject({ created: true });

    // 6. The gate of the promotion passes; the person promotes, not the test.
    const report = await client.checkFlowPromotion({
      params: { environment: "test", id: imported.flow.id },
    });
    expect(report).toMatchObject({ passed: true, problems: [] });
    expect(report.mappings).toMatchObject([
      {
        name: "Fictitious grocer orders (EDIFACT ORDERS D.96A) to canonical order",
        lowConfidence: [],
      },
    ]);
    expect(report.mappings[0]?.fixtures.map((fixture) => fixture.passed)).toEqual([true, true]);
    expect((await client.listFlows({ params: { environment: "production" } })).items).toEqual([]);
    const version = imported.mappings[0];
    expect(
      (
        await client.getMappingVersion({
          params: { id: version?.mappingId as string, version: String(version?.version) },
        })
      ).status,
    ).toBe("draft");
  }, 120_000);
});
