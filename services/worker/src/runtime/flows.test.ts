import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { folderFlows } from "./flows.ts";

/* The flows of a folder, read as `libredi convert` reads them: the reference flows of examples. */

const repo = new URL("../../../../", import.meta.url);
let folder: string;

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "libredi-flows-"));
  for (const name of ["orders-to-csv", "csv-to-desadv"]) {
    await cp(new URL(`examples/flows/${name}/`, repo), join(folder, name), { recursive: true });
    await writeFile(join(folder, name, "deliver.yaml"), `endpoint: ${name}-out\n`);
  }
});
afterAll(() => rm(folder, { recursive: true, force: true }));

describe("flows read from a folder", () => {
  it("takes the direction and the message from the mapping on the EDIFACT side", async () => {
    const flows = await folderFlows(folder, new Map([["7", "csv-to-desadv"]]), []);
    const inbound = await flows.get("orders-to-csv");
    expect(inbound).toMatchObject({
      direction: "inbound",
      message: { type: "ORDERS", version: "D", release: "96A" },
      endpoint: "orders-to-csv-out",
    });
    // Its first mapping is the ERP's, which reads CSV into canonical documents: "inbound".
    const outbound = await flows.get("csv-to-desadv");
    expect(outbound).toMatchObject({
      direction: "outbound",
      message: { type: "DESADV", version: "D", release: "96A", associationCode: "EAN007" },
      envelope: { lineBreak: "\n" },
    });
    expect((await flows.get("7"))?.id).toBe("7");
    expect(flows.ids).toEqual(expect.arrayContaining(["orders-to-csv", "csv-to-desadv", "7"]));
  });
});
