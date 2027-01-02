import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
import { loadCsvFormat } from "@libredi/erp-formats";
import { type Job, PermanentError, type SqlClient } from "@libredi/queue";
import {
  type Archive,
  createPipeline,
  type Flow,
  type InboundFlow,
  MESSAGES_QUEUE,
  MemoryFlows,
  MemoryMessageStore,
  type PipelineDependencies,
  type Translator,
} from "../index.ts";

/*
 * A file of many orders through the whole pipeline, for the tests that count what it costs: the
 * calls, the jobs, the files open and the memory. The queue is a list, the archive a temporary
 * folder that is not flushed to disk, and the mapping a few lines of TypeScript, so that what is
 * left is the pipeline. Fictitious orders.
 */

/** An inbound file of `orders` ORDERS of `lines` lines each, in one interchange. */
export function ordersFile(orders: number, lines: number, reference = "IC000112"): Uint8Array {
  const parts = [`UNA:+.? 'UNB+UNOA:3+9520000000011:14+9520000000035:14+301015:0830+${reference}'`];
  for (let n = 1; n <= orders; n++) {
    parts.push(
      `UNH+${n}+ORDERS:D:01B:UN'BGM+220+PO-${n}+9'DTM+137:20301015:102'` +
        "NAD+BY+9520000000011::9'NAD+SU+9520000000035::9'",
    );
    for (let line = 1; line <= lines; line++) {
      parts.push(`LIN+${line}++9520000010010:EN'QTY+21:${line * 10}:PCE'`);
    }
    parts.push(`UNS+S'CNT+2:${lines}'UNT+${8 + 2 * lines}+${n}'`);
  }
  parts.push(`UNZ+${orders}+${reference}'`);
  return new TextEncoder().encode(parts.join(""));
}

export const ordersFlow: InboundFlow = {
  direction: "inbound",
  id: "orders",
  message: { type: "ORDERS", version: "D", release: "01B", agency: "UN" },
  registries: corpusRegistries,
  mappings: [{ name: "orders", version: 1, versionId: "1", fields: {} }],
  format: loadCsvFormat({
    formatVersion: 1,
    format: "csv",
    files: [
      {
        name: "orders.csv",
        records: [
          {
            name: "line",
            source: "lines",
            columns: [
              { name: "ORDER", documentField: "number" },
              { name: "LINE", field: "line" },
              { name: "GTIN", field: "gtin" },
              { name: "QUANTITY", field: "quantity" },
            ],
          },
        ],
      },
    ],
  }) as InboundFlow["format"],
  outputName: "orders.csv",
  endpoint: "erp-orders",
};

/** What the tests read of the tree of an order (readMessage of @libredi/edifact). */
interface OrderTree {
  readonly BGM: { readonly e2: { readonly c1: string } };
  readonly SG28: readonly {
    readonly LIN: { readonly e1: string; readonly e3: { readonly c1: string } };
    readonly QTY: readonly { readonly e1: { readonly c2: string } }[];
  }[];
}

/** What a mapping makes of the tree of an order: its number and its lines. */
export const mapOrder = (tree: OrderTree) => ({
  number: tree.BGM.e2.c1,
  lines: tree.SG28.map(({ LIN, QTY }) => ({
    line: LIN.e1,
    gtin: LIN.e3.c1,
    quantity: QTY[0]?.e1.c2 ?? "0",
  })),
});

/** The archive in a temporary folder, counting; nothing is flushed, the files go with the test. */
export async function countingArchive(): Promise<
  Archive & {
    /** Most writes and most reads under way at the same time. */
    readonly most: { writes: number; reads: number };
    remove(sha256: string): Promise<void>;
    close(): Promise<void>;
  }
> {
  const folder = await mkdtemp(join(tmpdir(), "libredi-orders-"));
  const now = { writes: 0, reads: 0 };
  const most = { writes: 0, reads: 0 };
  const during = async <T>(kind: "writes" | "reads", work: () => Promise<T>): Promise<T> => {
    now[kind]++;
    most[kind] = Math.max(most[kind], now[kind]);
    try {
      return await work();
    } finally {
      now[kind]--;
    }
  };
  const size = async (sha256: string) =>
    (await stat(join(folder, sha256)).catch(() => undefined))?.size;
  return {
    most,
    put: (bytes) =>
      during("writes", async () => {
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        // Whole or not there, as the archive has it: others may read or write the same file.
        const part = join(folder, `${randomUUID()}.part`);
        await writeFile(part, bytes);
        await rename(part, join(folder, sha256));
        return sha256;
      }),
    get: (sha256) =>
      during("reads", async () => new Uint8Array(await readFile(join(folder, sha256)))),
    has: async (sha256) => (await size(sha256)) !== undefined,
    size,
    remove: (sha256) => rm(join(folder, sha256)),
    close: () => rm(folder, { recursive: true, force: true }),
  };
}

/** A translator that runs {@link mapOrder}, counting. `fails`: what stops a call, if anything. */
export function countingTranslator(
  archive: Archive,
  fails: (call: number, order: string) => Error | undefined = () => undefined,
): Translator & { readonly calls: () => number; readonly most: () => number } {
  let calls = 0;
  let now = 0;
  let most = 0;
  return {
    calls: () => calls,
    most: () => most,
    async runMapping(_mapping, input) {
      const call = ++calls;
      now++;
      most = Math.max(most, now);
      try {
        const output = mapOrder(JSON.parse(Buffer.from(await archive.get(input)).toString()));
        const error = fails(call, output.number);
        if (error !== undefined) throw error;
        return await archive.put(Buffer.from(JSON.stringify(output)));
      } finally {
        now--;
      }
    },
  };
}

export interface Run {
  /** The states of the message, with the code of its error. */
  readonly transitions: (string | null)[][];
  /** The message of the error of each of them. */
  readonly errors: (string | undefined)[];
  /** The mapping versions recorded when it was mapped. */
  readonly versions: readonly string[] | undefined;
  /** The jobs that ran, in order, and the bytes of the payload of each. */
  readonly jobs: { readonly type: string; readonly bytes: number; readonly failed?: string }[];
  /** The files sent to the connectors. */
  readonly delivered: string[];
  /** Whose turn in the queue each job sent after the first takes (partnerGroup), each once. */
  readonly groups: readonly unknown[];
}

export type WorkerOptions = Partial<PipelineDependencies> & {
  readonly flow?: () => Flow;
  /** Called after each job. */
  readonly between?: (job: Job) => Promise<void> | void;
};

/** {@link startWorker}, for one file. */
export const runFile = (
  file: Uint8Array,
  archive: Archive,
  translator: Translator,
  options: WorkerOptions = {},
): Promise<Run> => startWorker(archive, translator, options)(file);

/**
 * A replica of the worker, as a function that receives a file and runs its jobs until none is left;
 * called several times at once, it runs as many jobs at once. A job that fails is run again, as the
 * queue does, up to 3 times, unless a retry cannot fix it.
 */
export function startWorker(
  archive: Archive,
  translator: Translator,
  { flow = () => ordersFlow, between, ...dependencies }: WorkerOptions = {},
): (file: Uint8Array) => Promise<Run> {
  const store = new MemoryMessageStore();
  store.identifiers.set("1", [{ qualifier: "14", value: "9520000000011" }]);
  const handler = createPipeline({
    store,
    archive,
    translator,
    flows: { get: (flowId, request) => new MemoryFlows([flow()]).get(flowId, request) },
    ...dependencies,
  });
  return async (file) => {
    const fileSha256 = await archive.put(file);
    const id = randomUUID();
    store.add({
      id,
      environment: "test",
      flowId: "orders",
      state: "received",
      fileSha256,
      partner: "1",
    });
    const queue: Job[] = [
      {
        type: "message.parse",
        version: 1,
        messageId: id,
        environment: "test",
        enqueuedAt: new Date().toISOString(),
        payload: { fileSha256 },
      },
    ];
    const delivered: string[] = [];
    const groups = new Set<unknown>();
    let sent: Job[] = [];
    const client = {
      query: async (text: string, values: unknown[] = []) => {
        if (text.includes("pgmq.send")) {
          const job = JSON.parse(values[1] as string) as Job;
          if (values[0] === MESSAGES_QUEUE) {
            sent.push(job);
            groups.add(JSON.parse((values[2] as string | null) ?? "{}")["x-pgmq-group"]);
          } else delivered.push(job.payload["archiveSha256"] as string);
        }
        return { rows: [{ id: "1" }] };
      },
    } as unknown as SqlClient;
    const jobs: Run["jobs"][number][] = [];
    let attempt = 1;
    for (let job = queue[0]; job !== undefined; job = queue[0]) {
      const bytes = JSON.stringify(job.payload).length;
      sent = [];
      const delivery = { msgId: "1", attempt, signal: new AbortController().signal };
      try {
        await handler(job, client, delivery);
      } catch (error) {
        jobs.push({ type: job.type, bytes, failed: String(error) });
        if (error instanceof PermanentError || ++attempt > 3) throw error;
        continue;
      }
      jobs.push({ type: job.type, bytes });
      attempt = 1;
      queue.shift();
      queue.push(...sent);
      await between?.(job);
    }
    const transitions = store.transitions.get(id) ?? [];
    return {
      transitions: transitions.map((t) => [t.to, t.error?.code ?? null]),
      errors: transitions.map((t) => t.error?.message),
      versions: transitions.find((t) => t.to === "mapped")?.configuration?.mappingVersionIds,
      jobs,
      delivered,
      groups: [...groups],
    };
  };
}
