import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { PGlite } from "@electric-sql/pglite";
import { type AlertSettings, findIncidents } from "@libredi/alerts";
import { acknowledge } from "@libredi/edifact";
import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
import { loadCsvFormat } from "@libredi/erp-formats";
import { move } from "@libredi/lifecycle";
import { createQueue, type Job, processJobs, sendJob } from "@libredi/queue";
import { databaseWithPgmq } from "@libredi/queue/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  acknowledgementSnapshots,
  createPipeline,
  DELIVER_QUEUE,
  LocalTranslator,
  MESSAGES_QUEUE,
  MemoryArchive,
  MemoryFlows,
  MemoryMessageStore,
  MemoryReferences,
  type OutboundFlow,
  pipelineJobs,
} from "./index.ts";

/*
 * A CONTRL that comes back for an interchange the worker sent (#50): written here by the engine's
 * own acknowledge(), as the partner would, on the interchange as it was sent or damaged.
 */

const repo = new URL("../../../../", import.meta.url);
const read = (path: string) => readFile(new URL(path, repo));
const yaml = async (path: string) =>
  parse(new TextDecoder().decode(await read(path))) as Record<string, unknown>;

let db: PGlite;
let archive: MemoryArchive;
let store: MemoryMessageStore;
let handler: ReturnType<typeof createPipeline>;

async function ordrspFlow(): Promise<OutboundFlow> {
  const folder = "examples/flows/csv-to-ordrsp/";
  const settings = await yaml(`${folder}flow.yaml`);
  const { lineBreak: _, ...envelope } = settings["envelope"] as Record<string, unknown>;
  return {
    direction: "outbound",
    id: "csv-to-ordrsp",
    message: {
      type: "ORDRSP",
      version: "D",
      release: "96A",
      agency: "UN",
      associationCode: "EAN008",
    },
    registries: corpusRegistries,
    mappings: await Promise.all(
      (settings["mappings"] as string[]).map(
        async (file) =>
          (await yaml(`${folder}${file}`)) as unknown as OutboundFlow["mappings"][number],
      ),
    ),
    format: loadCsvFormat(
      await yaml(`${folder}order-confirmation.csv.yaml`),
    ) as OutboundFlow["format"],
    envelope: { ...envelope, lineBreak: "\n" } as unknown as OutboundFlow["envelope"],
    endpoint: "distributor-sftp",
  };
}

const drain = async () => {
  for (let round = 0; round < 10; round++) {
    if ((await processJobs(db, pipelineJobs, MESSAGES_QUEUE, handler, { batch: 5 })).length === 0)
      return;
  }
};

const send = (
  type: string,
  messageId: string,
  fileSha256: string,
  environment: "test" | "production" = "test",
) =>
  sendJob(db, pipelineJobs, MESSAGES_QUEUE, {
    type,
    version: 1,
    messageId,
    environment,
    enqueuedAt: new Date().toISOString(),
    payload: { fileSha256 },
  });

/**
 * An order confirmation sent to the distributor and delivered by the connectors: its interchange.
 * `null`: their result is still to come; `failed`: they could not tell that it arrived.
 */
async function sentAndDelivered(
  environment: "test" | "production" = "test",
  result: "delivered" | "failed" | null = "delivered",
): Promise<{ id: string; edifact: Uint8Array }> {
  const id = randomUUID();
  const fileSha256 = await archive.put(
    new Uint8Array(await read("examples/flows/csv-to-ordrsp/fixtures/ors-1000.csv")),
  );
  store.add({
    id,
    environment,
    flowId: "csv-to-ordrsp",
    state: "received",
    fileSha256,
    fileName: "order-confirmation.csv",
    partner: "Sample Retail",
  });
  await send("message.parse", id, fileSha256, environment);
  await drain();
  if (result !== null) {
    const error = { code: "DELIVERY_FAILED", message: "No answer from the server." };
    await store.record(
      db,
      id,
      move("mapped", result, {
        component: "connectors",
        ...(result === "failed" ? { error } : {}),
      }),
    );
  }
  const rows = (await db.query<{ message: Job }>(`SELECT message FROM pgmq.q_${DELIVER_QUEUE}`))
    .rows;
  const job = rows.find((row) => row.message.messageId === id)?.message as Job;
  return { id, edifact: await archive.get(job.payload["archiveSha256"] as string) };
}

/**
 * A CONTRL for an interchange, received as a message of its own through an endpoint of `partner`
 * (the partner the order confirmations are sent to, unless a test says otherwise; null: none).
 */
async function receiveContrl(
  contrl: Uint8Array,
  partner: string | null = "Sample Retail",
  environment: "test" | "production" = "test",
): Promise<string> {
  const id = randomUUID();
  const fileSha256 = await archive.put(contrl);
  store.add({
    id,
    environment,
    flowId: "contrl-from-distributor",
    state: "received",
    fileSha256,
    ...(partner === null ? {} : { partner }),
  });
  await send("contrl.receive", id, fileSha256, environment);
  await drain();
  return id;
}

const partnerContrl = (
  interchange: Uint8Array,
  options: { test?: boolean; rejected?: boolean } = {},
) => {
  const answer = acknowledge(interchange, {
    ...options,
    reference: "CT000001",
    always: true,
    validate: { registries: [...corpusRegistries] },
  });
  return answer.interchanges[0]?.contrl as Uint8Array;
};

const history = (id: string) => store.transitions.get(id)?.map((t) => `${t.from}>${t.to}`);

/** The worker with the flow of the order confirmations, and what a test changes in it. */
async function workerWith(changes: Partial<OutboundFlow> = {}): Promise<void> {
  handler = createPipeline({
    store,
    archive,
    translator: new LocalTranslator(archive),
    flows: new MemoryFlows([{ ...(await ordrspFlow()), ...changes }]),
    references: new MemoryReferences({ first: 900 }),
    now: () => new Date("2030-10-16T09:00Z"),
  });
}

beforeEach(async () => {
  db = await databaseWithPgmq();
  await createQueue(db, MESSAGES_QUEUE);
  await createQueue(db, DELIVER_QUEUE);
  archive = new MemoryArchive();
  store = new MemoryMessageStore();
  // The recipient of the order confirmations (the flow's envelope): the sender of their CONTRL.
  store.identifiers.set("Sample Retail", [{ value: "9520000000011", qualifier: "14" }]);
  store.identifiers.set("Other Retail", [{ value: "9520000000028", qualifier: "14" }]);
  await workerWith();
}, 20_000);
afterEach(() => db.close());

describe("acknowledgements (CONTRL) of what the worker sent", () => {
  it("moves a delivered message to acknowledged when the partner accepts it", async () => {
    const sent = await sentAndDelivered();
    const contrl = await receiveContrl(partnerContrl(sent.edifact));
    expect(history(sent.id)?.slice(-1)).toEqual(["delivered>acknowledged"]);
    expect(history(contrl)).toEqual([
      "received>parsed",
      "parsed>validated",
      "validated>acknowledged",
    ]);
  });

  it("applies none marked as a test in production, which sends no test (#919)", async () => {
    // The numbers of both environments start at 1: this one answers a test of the same number.
    for (const rejected of [false, true]) {
      const sent = await sentAndDelivered("production");
      const contrl = await receiveContrl(
        partnerContrl(sent.edifact, { test: true, rejected }),
        "Sample Retail",
        "production",
      );
      expect(store.transitions.get(contrl)?.at(-1)).toMatchObject({
        to: "failed",
        error: {
          code: "TEST_IN_PRODUCTION",
          message: expect.stringMatching(/Interchange 1 .* test environment/),
        },
      });
      expect(store.messages.get(sent.id)?.state).toBe("delivered");
      // The partner's answer for production, which comes after.
      await receiveContrl(partnerContrl(sent.edifact), "Sample Retail", "production");
      expect(store.messages.get(sent.id)?.state).toBe("acknowledged");
    }
  });

  it("applies one marked as a test in test, and where the flow that sent says so (#919)", async () => {
    for (const [environment, acceptTests] of [
      ["test", false],
      ["production", true],
    ] as const) {
      await workerWith({ acceptTests });
      const sent = await sentAndDelivered(environment);
      await receiveContrl(
        partnerContrl(sent.edifact, { test: true }),
        "Sample Retail",
        environment,
      );
      expect([environment, store.messages.get(sent.id)?.state]).toEqual([
        environment,
        "acknowledged",
      ]);
    }
  });

  it("applies nothing of a file with a test when a flow it answers takes none, or none is known (#919)", async () => {
    const flow = await ordrspFlow();
    handler = createPipeline({
      store,
      archive,
      translator: new LocalTranslator(archive),
      flows: new MemoryFlows([flow, { ...flow, id: "takes-tests", acceptTests: true }]),
      references: new MemoryReferences({ first: 900 }),
      now: () => new Date("2030-10-16T09:00Z"),
    });
    const one = await sentAndDelivered("production");
    const two = await sentAndDelivered("production");
    const taking = store.messages.get(two.id);
    store.messages.set(two.id, {
      ...(taking as NonNullable<typeof taking>),
      flowId: "takes-tests",
    });
    const code = async (contrl: Uint8Array) => {
      const id = await receiveContrl(contrl, "Sample Retail", "production");
      return store.transitions.get(id)?.at(-1)?.error?.code ?? "applied";
    };
    const marked = partnerContrl(two.edifact, { test: true });
    const both = new Uint8Array([...partnerContrl(one.edifact), ...marked]);
    expect(await code(both)).toBe("TEST_IN_PRODUCTION");
    expect(store.messages.get(two.id)?.state).toBe("delivered");
    expect(await code(marked)).toBe("applied");
    expect(store.messages.get(two.id)?.state).toBe("acknowledged");
    // For an interchange that production never sent: no setting would change that.
    const unknown = new TextDecoder().decode(marked).replace("UCI+IC000901+", "UCI+IC000777+");
    expect(unknown).toContain("IC000777");
    expect(await code(new TextEncoder().encode(unknown))).toBe("CONTRL_NOT_MATCHED");
  });

  it("recognises a CONTRL that comes with the first job of any received file, as the intake sends it", async () => {
    const sent = await sentAndDelivered();
    const id = randomUUID();
    const fileSha256 = await archive.put(partnerContrl(sent.edifact));
    store.add({
      id,
      environment: "test",
      flowId: "csv-to-ordrsp",
      state: "received",
      fileSha256,
      partner: "Sample Retail",
    });
    await send("message.parse", id, fileSha256);
    await drain();
    expect(history(sent.id)?.slice(-1)).toEqual(["delivered>acknowledged"]);
    expect(history(id)).toEqual(["received>parsed", "parsed>validated", "validated>acknowledged"]);
  });

  it("fails a delivered message the partner rejects, with its reasons in plain words", async () => {
    const sent = await sentAndDelivered();
    // What the partner received had a wrong segment count in UNT.
    const text = new TextDecoder()
      .decode(sent.edifact)
      .replace(/UNT\+(\d+)\+1'/, (_all, count) => `UNT+${Number(count) + 1}+1'`);
    await receiveContrl(partnerContrl(new TextEncoder().encode(text)));
    const last = store.transitions.get(sent.id)?.at(-1);
    expect(`${last?.from}>${last?.to}`).toBe("delivered>failed");
    expect(last?.error?.code).toBe("CONTRL_REJECTED");
    expect(last?.error?.message).toContain(
      "the control count does not match what was received (code 29)",
    );
  });

  it("applies no CONTRL of a file that holds an order too, whichever job reads it (#651)", async () => {
    const sent = await sentAndDelivered();
    const order = new TextDecoder().decode(
      await read("samples/edifact/valid/orders-d96a-s3-unoa-minimal.edi"),
    );
    const mixed = new TextDecoder().decode(partnerContrl(sent.edifact)) + order;
    const contrl = await receiveContrl(new TextEncoder().encode(mixed));
    const last = store.transitions.get(contrl)?.at(-1);
    expect([last?.to, last?.error?.code]).toEqual(["failed", "CONTRL_MIXED"]);
    expect(store.messages.get(sent.id)?.state).toBe("delivered");
  });

  /** The partner's CONTRL for what was sent, with one change. */
  const changed = (edifact: Uint8Array, from: RegExp, to: string) => {
    const whole = new TextDecoder().decode(partnerContrl(edifact));
    const other = whole.replace(from, to);
    expect(other).not.toBe(whole);
    return new TextEncoder().encode(other);
  };

  it("fails a message the partner rejects in an interchange it only says it received (#651)", async () => {
    const sent = await sentAndDelivered();
    const contrl = await receiveContrl(
      changed(sent.edifact, /(UCI\+.*)\+7'(\s*UCM\+.*)\+7'/, "$1+8'$2+4+12'"),
    );
    expect(store.transitions.get(sent.id)?.at(-1)?.error?.code).toBe("CONTRL_REJECTED");
    expect(store.messages.get(contrl)?.state).toBe("acknowledged");
  });

  it("applies the answer once when a receipt stands beside it, in whatever order and state", async () => {
    const states = [
      ["delivered", sentAndDelivered],
      // The delivery result is still to come, or the connectors could not tell.
      ["mapped", () => sentAndDelivered("test", null)],
      ["failed", () => sentAndDelivered("test", "failed")],
    ] as const;
    for (const [state, sentIn] of states) {
      for (const [says, to] of [
        ["87", "acknowledged"],
        ["78", "acknowledged"],
        ["84", "failed"],
        ["48", "failed"],
        ["88", "delivered"],
      ] as const) {
        const sent = await sentIn();
        expect(store.messages.get(sent.id)?.state).toBe(state);
        // One CONTRL message with two UCI for the same interchange, as a network gathers them.
        const text = new TextDecoder().decode(partnerContrl(sent.edifact));
        const uci = /UCI\+.*(?=\+7')/.exec(text)?.[0] as string;
        const answers = [...says].map((action) => `${uci}+${action}'`).join("\n");
        const both = text
          .replace(/UCI\+[\s\S]*(?=UNT\+)/, `${answers}\n`)
          .replace(/UNT\+\d+/, "UNT+4");
        const contrl = await receiveContrl(new TextEncoder().encode(both));
        const where = `${state}, ${says}`;
        expect(store.messages.get(sent.id)?.state, where).toBe(to);
        if (to === "failed") {
          expect(store.transitions.get(sent.id)?.at(-1)?.error?.code, where).toBe(
            "CONTRL_REJECTED",
          );
        }
        expect(store.messages.get(contrl)?.state, where).toBe("acknowledged");
        store.messages.delete(sent.id);
      }
    }
  });

  it("fails a CONTRL whose answer it does not understand, and leaves what was sent waiting (#651)", async () => {
    const sent = await sentAndDelivered();
    for (const [from, to] of [
      [/(UCI\+.*)\+7'/, "$1+5'"],
      [/(UCM\+.*)\+7'/, "$1+5'"],
    ] as const) {
      const contrl = await receiveContrl(changed(sent.edifact, from, to));
      const last = store.transitions.get(contrl)?.at(-1);
      expect([last?.to, last?.error?.code]).toEqual(["failed", "CONTRL_NOT_UNDERSTOOD"]);
      expect(last?.error?.message).toContain("interchange IC000900");
      expect(store.messages.get(sent.id)?.state).toBe("delivered");
    }
  });

  it("fails a CONTRL that names no interchange for what it says (#651)", async () => {
    const sent = await sentAndDelivered();
    // The UCM before the UCI it is under.
    const contrl = await receiveContrl(
      changed(sent.edifact, /(UCI\+[^']*'\s*)(UCM\+[^']*'\s*)/, "$2$1"),
    );
    const last = store.transitions.get(contrl)?.at(-1);
    expect([last?.to, last?.error?.code]).toEqual(["failed", "CONTRL_NOT_UNDERSTOOD"]);
    expect(last?.error?.message).toMatch(/The UCM segment here does not say .* \(line \d+, /);
    expect(store.messages.get(sent.id)?.state).toBe("delivered");
  });

  it("fails a CONTRL that answers an interchange that was not sent, and touches nothing else", async () => {
    const sent = await sentAndDelivered();
    const other = partnerContrl(
      new Uint8Array(await read("samples/edifact/valid/ordrsp-d96a-s3-unoa-accepted.edi")),
    );
    const contrl = await receiveContrl(other);
    const last = store.transitions.get(contrl)?.at(-1);
    expect(`${last?.from}>${last?.to}`).toBe("parsed>failed");
    expect(last?.error?.code).toBe("CONTRL_NOT_MATCHED");
    expect(store.messages.get(sent.id)?.state).toBe("delivered");
  });

  it("matches a CONTRL only with the interchanges sent to the partner of its endpoint", async () => {
    const sent = await sentAndDelivered();
    // The same CONTRL, sent by the other partner with its own identifier, through its own endpoint.
    const text = new TextDecoder()
      .decode(partnerContrl(sent.edifact))
      .replace("+9520000000011:14+", "+9520000000028:14+");
    const contrl = await receiveContrl(new TextEncoder().encode(text), "Other Retail");
    const last = store.transitions.get(contrl)?.at(-1);
    expect(`${last?.from}>${last?.to}`).toBe("parsed>failed");
    expect(last?.error?.code).toBe("CONTRL_NOT_MATCHED");
    expect(store.messages.get(sent.id)?.state).toBe("delivered");
    // The partner's own CONTRL still acknowledges it.
    await receiveContrl(partnerContrl(sent.edifact));
    expect(store.messages.get(sent.id)?.state).toBe("acknowledged");
  });

  it("fails a CONTRL whose sender is not an identifier of the partner of its endpoint, and touches nothing", async () => {
    const sent = await sentAndDelivered();
    // The CONTRL names the interchange sent to Sample Retail, sent by the other partner's
    // identifier, through an endpoint of Sample Retail.
    const text = new TextDecoder()
      .decode(partnerContrl(sent.edifact))
      .replace("+9520000000011:14+", "+9520000000028:14+");
    const contrl = await receiveContrl(new TextEncoder().encode(text));
    const last = store.transitions.get(contrl)?.at(-1);
    expect(`${last?.from}>${last?.to}`).toBe("parsed>failed");
    expect(last?.error?.code).toBe("CONTRL_SENDER_NOT_PARTNER");
    expect(last?.error?.message).toContain("9520000000028:14");
    expect(store.messages.get(sent.id)?.state).toBe("delivered");
  });

  it("checks the qualifier of the sender when the partner's identifier has one", async () => {
    const sent = await sentAndDelivered();
    const text = new TextDecoder()
      .decode(partnerContrl(sent.edifact))
      .replace("+9520000000011:14+", "+9520000000011:ZZ+");
    const contrl = await receiveContrl(new TextEncoder().encode(text));
    expect(store.transitions.get(contrl)?.at(-1)?.error?.code).toBe("CONTRL_SENDER_NOT_PARTNER");
    expect(store.messages.get(sent.id)?.state).toBe("delivered");
  });

  it("fails a file of several CONTRLs when one sender is not an identifier of the partner", async () => {
    const sent = await sentAndDelivered();
    const own = new TextDecoder().decode(partnerContrl(sent.edifact));
    const both = own + own.replace("+9520000000011:14+", "+9520000000028:14+");
    const contrl = await receiveContrl(new TextEncoder().encode(both));
    const error = store.transitions.get(contrl)?.at(-1)?.error;
    expect(error?.code).toBe("CONTRL_SENDER_NOT_PARTNER");
    expect(error?.message).toContain("(UNB 9520000000028:14)");
    expect(store.messages.get(sent.id)?.state).toBe("delivered");
  });

  it("takes an identifier of the partner without qualifier for a sender of any qualifier", async () => {
    store.identifiers.set("Sample Retail", [{ value: "9520000000011", qualifier: "" }]);
    const sent = await sentAndDelivered();
    const text = new TextDecoder()
      .decode(partnerContrl(sent.edifact))
      .replace("+9520000000011:14+", "+9520000000011:ZZ+");
    await receiveContrl(new TextEncoder().encode(text));
    expect(store.messages.get(sent.id)?.state).toBe("acknowledged");
  });

  it("fails a CONTRL whose sender another partner could own too, names neither, and touches nothing", async () => {
    // As identifiers recorded before the api refused such a pair (#485) can be: the other
    // partner's, without qualifier (which takes any), has the value Sample Retail sends under.
    store.identifiers.set("Other Retail", [{ value: "9520000000011", qualifier: "" }]);
    const sent = await sentAndDelivered();
    const contrl = await receiveContrl(partnerContrl(sent.edifact));
    const last = store.transitions.get(contrl)?.at(-1);
    expect(`${last?.from}>${last?.to}`).toBe("parsed>failed");
    expect(last?.error?.code).toBe("CONTRL_SENDER_AMBIGUOUS");
    expect(last?.error?.message).not.toMatch(/Retail|9520000000011/);
    expect(store.messages.get(sent.id)?.state).toBe("delivered");
    // Once the other partner's identifier has its own qualifier, the CONTRL is read.
    store.identifiers.set("Other Retail", [{ value: "9520000000011", qualifier: "ZZ" }]);
    await receiveContrl(partnerContrl(sent.edifact));
    expect(store.messages.get(sent.id)?.state).toBe("acknowledged");
  });

  it.each([
    ["in a segment", (whole: string) => `${whole}UNB+UNOA:3+A`, "UNEXPECTED_END_OF_FILE"],
    // What it still says may leave a rejection out: the UCM of a message came next.
    [
      "between two segments",
      (whole: string) => whole.slice(0, whole.indexOf("'", whole.indexOf("UCI+")) + 1),
      "MISSING_ENVELOPE_SEGMENT",
    ],
    [
      "in its middle, a segment lost",
      (whole: string) => whole.replace(/UCM\+[^']*'\n?/, ""),
      "UNT_COUNT_MISMATCH",
    ],
  ])(
    "fails a CONTRL file cut %s, with the place, and applies none of it (#651)",
    async (_name, damage, code) => {
      const sent = await sentAndDelivered();
      const whole = new TextDecoder().decode(partnerContrl(sent.edifact));
      const damaged = damage(whole);
      expect(damaged).not.toBe(whole);
      const contrl = await receiveContrl(new TextEncoder().encode(damaged));
      expect(history(contrl)).toEqual(["received>failed"]);
      const error = store.transitions.get(contrl)?.[0]?.error;
      expect(error?.code).toBe(code);
      expect(error?.issues?.[0]?.offset).toEqual(expect.any(Number));
      expect(store.messages.get(sent.id)?.state).toBe("delivered");
      // The partner sends it again, whole.
      await receiveContrl(new TextEncoder().encode(whole));
      expect(store.messages.get(sent.id)?.state).toBe("acknowledged");
    },
  );

  it("fails a CONTRL that came through an endpoint of no partner, and touches nothing", async () => {
    const sent = await sentAndDelivered();
    const contrl = await receiveContrl(partnerContrl(sent.edifact), null);
    expect(history(contrl)).toEqual(["received>parsed", "parsed>failed"]);
    expect(store.transitions.get(contrl)?.at(-1)?.error?.code).toBe("CONTRL_NO_PARTNER");
    expect(store.messages.get(sent.id)?.state).toBe("delivered");
  });

  it("fails a file that holds no CONTRL", async () => {
    const contrl = await receiveContrl(
      new Uint8Array(await read("samples/edifact/valid/orders-d96a-s3-unoa-minimal.edi")),
    );
    expect(history(contrl)).toEqual(["received>failed"]);
    expect(store.transitions.get(contrl)?.[0]?.error?.code).toBe("NOT_A_CONTRL");
  });

  it("alerts on a delivered message whose CONTRL does not come in time, and no more once it comes", async () => {
    const sent = await sentAndDelivered();
    const settings: AlertSettings = {
      environment: "test",
      failed: true,
      stuckAfterMinutes: null,
      acknowledgementWithinMinutes: 240,
      consoleUrl: "https://libredi.example.com",
      channels: [],
    };
    const delivered = store.messages.get(sent.id)?.since as Date;
    const later = new Date(delivered.getTime() + 5 * 3_600_000);
    const waiting = acknowledgementSnapshots(await store.awaitingAcknowledgement(db, "test"));
    expect(findIncidents(waiting, settings, later)).toMatchObject([
      {
        kind: "missing-acknowledgement",
        message: { id: sent.id, reference: "IC000900", partner: "Sample Retail" },
      },
    ]);
    expect(findIncidents(waiting, settings, new Date(delivered.getTime() + 60_000))).toEqual([]);
    await receiveContrl(partnerContrl(sent.edifact));
    expect(acknowledgementSnapshots(await store.awaitingAcknowledgement(db, "test"))).toEqual([]);
  });
});
