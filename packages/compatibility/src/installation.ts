import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { pathToFileURL } from "node:url";
import { createApiClient } from "@libredi/api-client";
import { cli } from "@libredi/cli/testing";
import { parse } from "yaml";
import type { Break } from "./accepted.ts";
import { ROOT, type Tree } from "./baseline.ts";
import { flowsOf } from "./release.ts";

/*
 * The flows of a release in an installation of today: `libredi flow import`, with the options the
 * release had, writes them into a running api (in memory), and the gate of the promotion passes.
 */

const TOKEN = `libredi_0123456789abcdef_${"c".repeat(43)}`;

interface Api {
  readonly server: Server;
  close(): Promise<void>;
}

export async function installationBreaks(tree: Tree): Promise<Break[]> {
  const { createApiServer } = (await import(
    /* @vite-ignore */ pathToFileURL(`${ROOT}services/api/src/server.ts`).href
  )) as { createApiServer(env: NodeJS.ProcessEnv, log: boolean): Promise<Api> };
  const api = await createApiServer({ LIBREDI_ADMIN_TOKEN: TOKEN }, false);
  const breaks: Break[] = [];
  try {
    api.server.listen(0, "127.0.0.1");
    await once(api.server, "listening");
    const url = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
    const client = createApiClient({ baseUrl: url, token: TOKEN });
    for (const environment of ["test", "production"]) {
      const params = { environment };
      const identifiers = [{ scheme: "gln", qualifier: "14", value: "9520000000011" } as const];
      await client.createPartner({ params, body: { name: "Sample Retail", identifiers } });
      await client.createEndpoint({ params, body: { name: "destination", kind: "local-folder" } });
    }

    for (const path of flowsOf(tree)) {
      const ran = await cli(
        [
          ...["flow", "import", `${tree.folder}${path}`, "--api", url, "--json"],
          ...["--partner", "Sample Retail", "--destination", "destination"],
        ],
        { env: { LIBREDI_API_TOKEN: TOKEN } },
      );
      if (ran.status !== 0) {
        breaks.push({ what: `${path}: is not imported`, how: `(${ran.status}) ${ran.err}` });
        continue;
      }
      const { name } = parse(tree.text(path)) as { name: string };
      const { items } = await client.listFlows({ params: { environment: "test" } });
      const flow = items.find((one) => one.name === name);
      if (flow === undefined) {
        breaks.push({ what: `${path}: is not imported`, how: `no flow is named ${name}` });
        continue;
      }
      const report = await client.checkFlowPromotion({
        params: { environment: "test", id: flow.id },
      });
      // A field of low confidence waits for a person: the gate of every release refuses it, and an
      // example has one on purpose. Any other reason is a break.
      const failed = report.mappings.flatMap(({ fixtures }) => fixtures.filter((f) => !f.passed));
      const waits = report.mappings.some(({ lowConfidence }) => lowConfidence.length > 0);
      if (failed.length > 0 || report.problems.length > 0 || !(report.passed || waits)) {
        breaks.push({
          what: `${path}: cannot be promoted`,
          how: JSON.stringify(failed.length > 0 ? failed : report, null, 2),
        });
      }
    }
  } finally {
    await api.close();
  }
  return breaks;
}
