import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { PGlite } from "@electric-sql/pglite";
import { readContrl } from "@libredi/edifact";
import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
import { loadCsvFormat } from "@libredi/erp-formats";
import { createQueue, type Job, processJobs, sendJob } from "@libredi/queue";
import { databaseWithPgmq } from "@libredi/queue/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  createPipeline,
  DELIVER_QUEUE,
  type InboundFlow,
  LocalTranslator,
  MESSAGES_QUEUE,
  MemoryArchive,
  MemoryFlows,
  MemoryMessageStore,
  MemoryReferences,
  pipelineJobs,
} from "./index.ts";

/*
 * The CONTRL the worker writes for an inbound interchange that asks for one (UNB 0031 = 1), sent
 * back to the partner by the connectors.
 */

const repo = new URL("../../../../", import.meta.url);
const read = (path: string) => readFile(new URL(path, repo));
const yaml = async (path: string) =>
  parse(new TextDecoder().decode(await read(path))) as Record<string, unknown>;
const ASKS = "samples/edifact/valid/orders-d01b-s3-unoa-test-interchange.edi";

let db: PGlite;
let archive: MemoryArchive;
let store: MemoryMessageStore;

async function flow(acknowledgements: boolean, release = "01B"): Promise<InboundFlow> {
  return {
    direction: "inbound",
    id: "distributor-orders",
    message: { type: "ORDERS", version: "D", release, agency: "UN" },
    registries: corpusRegistries,
    mappings: [
      (await yaml(
        "examples/flows/orders-to-csv/orders.mapping.yaml",
      )) as unknown as InboundFlow["mappings"][number],
    ],
    format: loadCsvFormat(
      await yaml("examples/flows/orders-to-csv/orders.csv.yaml"),
    ) as InboundFlow["format"],
    outputName: "orders.csv",
    endpoint: "erp-orders",
    // The sample is marked as a test (UNB 0035), and most of these tests are about production.
    acceptTests: true,
    ...(acknowledgements ? { acknowledgements: { endpoint: "distributor-sftp" } } : {}),
  };
}

async function receive(
  bytes: Uint8Array,
  withAcknowledgements = true,
  release = "01B",
  environment: "test" | "production" = "production",
  overrides: Partial<InboundFlow> = {},
): Promise<string> {
  const id = randomUUID();
  const fileSha256 = await archive.put(bytes);
  store.add({
    id,
    environment,
    flowId: "distributor-orders",
    state: "received",
    fileSha256,
    partner: "1",
  });
  await sendJob(db, pipelineJobs, MESSAGES_QUEUE, {
    type: "message.parse",
    version: 1,
    messageId: id,
    environment,
    enqueuedAt: new Date().toISOString(),
    payload: { fileSha256 },
  });
  const handler = createPipeline({
    store,
    archive,
    translator: new LocalTranslator(archive),
    flows: new MemoryFlows([{ ...(await flow(withAcknowledgements, release)), ...overrides }]),
    references: new MemoryReferences({ prefix: "CT", first: 1 }),
    now: () => new Date("2030-10-15T09:00Z"),
  });
  for (let round = 0; round < 10; round++) {
    if ((await processJobs(db, pipelineJobs, MESSAGES_QUEUE, handler, { batch: 5 })).length === 0)
      break;
  }
  return id;
}

/** The CONTRLs handed to the connectors, read back. */
async function contrls() {
  const jobs = (
    await db.query<{ message: Job }>(`SELECT message FROM pgmq.q_${DELIVER_QUEUE} ORDER BY msg_id`)
  ).rows
    .map((row) => row.message)
    .filter((job) => job.payload["endpoint"] === "distributor-sftp");
  return Promise.all(
    jobs.map(async (job) => ({
      job,
      reading: readContrl(await archive.get(job.payload["archiveSha256"] as string)),
    })),
  );
}

beforeEach(async () => {
  db = await databaseWithPgmq();
  await createQueue(db, MESSAGES_QUEUE);
  await createQueue(db, DELIVER_QUEUE);
  archive = new MemoryArchive();
  store = new MemoryMessageStore();
  // The UNB sender of the distributor's interchanges.
  store.identifiers.set("1", [{ qualifier: "14", value: "9520000000011" }]);
}, 20_000);
afterEach(() => db.close());

describe("the CONTRL the worker sends back", () => {
  it("accepts an interchange that asks for an acknowledgement, numbered, to the flow's endpoint", async () => {
    const id = await receive(new Uint8Array(await read(ASKS)));
    const [first, ...more] = await contrls();
    expect(more).toEqual([]);
    expect(first?.job).toMatchObject({
      type: "transport.deliver",
      messageId: id,
      payload: {
        endpoint: "distributor-sftp",
        fileName: "CT000001.contrl.edi",
        contentType: "application/EDIFACT",
      },
    });
    expect(first?.reading.acknowledgements).toMatchObject([
      { reference: "IC000112", outcome: "accepted" },
    ]);
    expect(store.transitions.get(id)?.[1]?.to).toBe("validated");
  });

  it.each([
    // The environment of the message, whether the interchange says it is a test, and the CONTRL's.
    ["test", false, true],
    ["test", true, true],
    ["production", false, false],
    ["production", true, true],
  ] as const)(
    "in %s, answers an interchange whose test indicator is %s with one that is %s (#604)",
    async (environment, received, answered) => {
      const marked = new TextDecoder("latin1").decode(await read(ASKS));
      const text = received ? marked : marked.replace("+LBRTEST+1'", "+LBRTEST'");
      expect(text === marked).toBe(received);
      await receive(new TextEncoder().encode(text), true, "01B", environment);
      const [answer] = await contrls();
      const contrl = new TextDecoder().decode(
        await archive.get(answer?.job.payload["archiveSha256"] as string),
      );
      const unb = contrl.split("\n").find((line) => line.startsWith("UNB"));
      expect(unb).toMatch(answered ? /\+CT000001\+\+\+\+\+\+1'$/ : /\+CT000001'$/);
    },
  );

  it("names the CONTRL with its message where other partners' CONTRLs go too, and a test's as a test (#608)", async () => {
    const bytes = new Uint8Array(await read(ASKS));
    const shared = {
      acknowledgements: { endpoint: "distributor-sftp", fileNames: "per-message" as const },
    };
    const first = await receive(bytes, true, "01B", "production", shared);
    const second = await receive(bytes, true, "01B", "test", shared);
    await receive(bytes, true, "01B", "test");
    const names = (await contrls()).map(({ job }) => job.payload["fileName"]);
    expect(names).toEqual([
      `CT000001-${first}.contrl.edi`,
      `CT000001-${second}.test.contrl.edi`,
      "CT000001.test.contrl.edi",
    ]);
  });

  it.each(["first", "last", "between"] as const)(
    "loses no order of a file whose CONTRL comes %s: the file fails, and its orders are rejected (#651)",
    async (place) => {
      const contrl = (await read("samples/edifact/valid/contrl-s3-unoa-accepted.edi"))
        .toString("latin1")
        // From the partner, as an interchange that asks for an answer itself, which it never gets.
        .replace(
          "UNB+UNOA:3+9520000000035:14+9520000000011:14",
          "UNB+UNOA:3+9520000000011:14+9520000000035:14",
        )
        .replace("+IC000119'", "+IC000119++++1'");
      const order = (await read(ASKS)).toString("latin1");
      const bare = (text: string) => text.slice(text.indexOf("UNB+"));
      const again = bare(order).replaceAll("IC000112", "IC000113");
      const text = {
        first: contrl + bare(order),
        last: order + bare(contrl),
        between: order + bare(contrl) + again,
      }[place];
      const id = await receive(new TextEncoder().encode(text));
      const moves = store.transitions.get(id) ?? [];
      expect(moves.map((move) => `${move.from}>${move.to}`)).toEqual([
        "received>parsed",
        "parsed>failed",
      ]);
      expect(moves.at(-1)?.error?.code).toBe("CONTRL_MIXED");
      expect(moves.at(-1)?.error?.message).toContain(
        place === "first"
          ? "interchange 1 of the file is an acknowledgement (CONTRL) and interchange 2 is not"
          : "interchange 2 of the file is an acknowledgement (CONTRL) and interchange 1 is not",
      );
      expect(store.documents.get(id)).toBeUndefined();
      // The partner knows that its orders were not taken; no CONTRL answers a CONTRL.
      const answers = (await contrls()).flatMap(({ reading }) => reading.acknowledgements);
      expect(answers.map((a) => [a.reference, a.outcome])).toEqual(
        (place === "between" ? ["IC000112", "IC000113"] : ["IC000112"]).map((r) => [r, "rejected"]),
      );
      expect((await contrls()).map(({ job }) => job.payload["fileName"])).toEqual(
        place === "between"
          ? ["CT000001.contrl.edi", "CT000002.contrl.edi"]
          : ["CT000001.contrl.edi"],
      );
    },
  );

  it("refuses a test interchange in production, and says so to the partner (#848)", async () => {
    // ASKS is marked as a test (UNB 0035).
    const text = (await read(ASKS)).toString("latin1");
    const real = text.replace("+LBRTEST+1'", "+LBRTEST'").replaceAll("IC000112", "IC000113");
    const bare = (file: string) => file.slice(file.indexOf("UNB+"));
    const last = (id: string) => store.transitions.get(id)?.at(-1);
    const encode = (file: string) => new TextEncoder().encode(file);
    const plain = { acceptTests: false };

    const test = await receive(encode(text), true, "01B", "production", plain);
    expect([last(test)?.from, last(test)?.to, last(test)?.error?.code]).toEqual([
      "parsed",
      "failed",
      "TEST_IN_PRODUCTION",
    ]);
    expect(last(test)?.error?.message).toContain("Interchange 1 of the file is marked as a test");
    // With a real one: the file is processed whole or not at all, and claims neither.
    const mixed = await receive(encode(real + bare(text)), true, "01B", "production", plain);
    expect(last(mixed)?.error?.message).toContain("Interchange 2 of the file");
    const alone = await receive(encode(real), true, "01B", "production", plain);
    expect(store.transitions.get(alone)?.some((move) => move.to === "validated")).toBe(true);
    // A flow that takes them, and the test environment, which takes both.
    for (const [environment, overrides] of [
      ["production", { acceptTests: true }],
      ["test", plain],
    ] as const) {
      const id = await receive(
        encode(text.replaceAll("IC000112", `IC-${environment.toUpperCase()}`)),
        true,
        "01B",
        environment,
        overrides,
      );
      expect(
        store.transitions.get(id)?.some((move) => move.to === "validated"),
        environment,
      ).toBe(true);
    }
    const answers = (await contrls()).flatMap(({ reading }) => reading.acknowledgements);
    expect(answers.map((a) => [a.reference, a.outcome])).toEqual([
      ["IC000112", "rejected"],
      ["IC000113", "rejected"],
      ["IC000112", "rejected"],
      ["IC000113", "accepted"],
      ["IC-PRODUCTION", "accepted"],
      ["IC-TEST", "accepted"],
    ]);
  });

  it("checks a partner's file, and answers it, with the rules of the partner (#711)", async () => {
    const directory = { agency: "UN", version: "D", release: "01B" };
    const text = (await read(ASKS)).toString("latin1");
    const numbered = (number: string, reference: string) => {
      const changed = text
        .replace(/(BGM\+[^+]*\+)[^+']+/, (_all, head: string) => `${head}${number}`)
        .replaceAll("IC000112", reference);
      expect(changed).toContain(number);
      return new TextEncoder().encode(changed);
    };
    const rules = (maxLength: number): Partial<InboundFlow> => ({
      overrides: [{ directory, dataElements: { "1004": { maxLength } } }],
    });
    const long = "P".repeat(36);
    const ends: (string | undefined)[] = [];
    for (const [number, reference, overrides] of [
      // Longer than the directory allows, then as long as the partner is allowed.
      [long, "IC1", {}],
      [long, "IC2", rules(40)],
      // As the directory allows, and longer than the partner says it writes.
      ["PO-12345", "IC3", rules(6)],
    ] as const) {
      const id = await receive(numbered(number, reference), true, "01B", "production", overrides);
      // What the check says: the mapping, written for another directory, comes after it.
      const moves = store.transitions.get(id) ?? [];
      const valid = moves.some((move) => move.to === "validated");
      ends.push(valid ? "validated" : moves.at(-1)?.error?.code);
    }
    expect(ends).toEqual(["VALUE_TOO_LONG", "validated", "VALUE_TOO_LONG"]);
    const answers = (await contrls()).flatMap(({ reading }) => reading.acknowledgements);
    expect(answers.map((a) => [a.reference, a.outcome])).toEqual([
      ["IC1", "rejected"],
      ["IC2", "accepted"],
      ["IC3", "rejected"],
    ]);
  });

  it("reads all that a partner's rules let it send, or fails the file at once (#711)", async () => {
    const directory = { agency: "UN", version: "D", release: "01B" };
    const text = (await read(ASKS)).toString("latin1");
    const bgm = /BGM\+[^']*'\s*/.exec(text)?.[0] as string;
    const second = bgm.replace(/(BGM\+[^+]*\+)[^+']+/, "$1SECOND");
    const twice = text
      .replace(bgm, `${bgm}${second}`)
      .replace(/UNT\+(\d+)/, (_all, n) => `UNT+${Number(n) + 1}`);
    const received = (reference: string, overrides: NonNullable<InboundFlow["overrides"]>) =>
      receive(
        new TextEncoder().encode(twice.replaceAll("IC000112", reference)),
        true,
        "01B",
        "production",
        { overrides },
      );
    // A rule that lets it come twice: both are in the tree the mappings read.
    const listed = await received("IC1", [
      { directory, messages: { ORDERS: { nodes: { BGM: { maxOccurs: 2 } } } } },
    ]);
    const sha256 = store.documents.get(listed)?.[0]?.edifact as string;
    const tree = JSON.parse(new TextDecoder().decode(await archive.get(sha256)));
    expect(JSON.stringify(tree.BGM)).toContain("SECOND");
    expect(tree.BGM).toHaveLength(2);
    // One that only hides the error: the tree has room for one, and the other would be lost.
    const hidden = await received("IC2", [
      { directory, severity: { TOO_MANY_REPETITIONS: "off" } },
    ]);
    const last = store.transitions.get(hidden)?.at(-1);
    expect([last?.from, last?.to, last?.error?.code]).toEqual([
      "parsed",
      "failed",
      "MESSAGE_NOT_READ",
    ]);
    expect(last?.error?.message).toContain("maxOccurs");
    const answers = (await contrls()).flatMap(({ reading }) => reading.acknowledgements);
    expect(answers.map((a) => a.outcome)).toEqual(["accepted", "rejected"]);
  });

  it("claims no interchange without a message, whatever the partner's rules let through (#921)", async () => {
    const directory = { agency: "UN", version: "D", release: "01B" };
    const overrides = [{ directory, severity: { EMPTY_INTERCHANGE: "off" as const } }];
    const text = (await read(ASKS)).toString("latin1");
    const [start, end] = [text.indexOf("UNH+"), text.indexOf("UNZ+")];
    const empty = `${text.slice(0, start)}${text.slice(end).replace(/^UNZ\+\d+/, "UNZ+0")}`;
    const received = (content: string) =>
      receive(new TextEncoder().encode(content), true, "01B", "production", { overrides });
    const last = (id: string) => store.transitions.get(id)?.at(-1);
    // Alone, the file holds nothing to process; beside an order, the order goes on.
    expect(last(await received(empty))?.error?.code).toBe("EMPTY_INTERCHANGE");
    const other = text.replaceAll("IC000112", "IC000113").replaceAll("PO-", "QO-");
    const una = /^UNA.{6}\s*/.exec(text)?.[0] ?? "";
    const beside = await received(`${empty}${other.slice(una.length)}`);
    expect(store.transitions.get(beside)?.some((move) => move.to === "validated")).toBe(true);
    // The order that comes under the reference of the empty one is not its duplicate; that of the
    // other is.
    const order = await received(text);
    expect(store.transitions.get(order)?.some((move) => move.to === "validated")).toBe(true);
    const again = await received(`${empty}${other.slice(una.length)}\n`);
    expect(last(again)).toMatchObject({ to: "duplicate", duplicateOf: beside });
    // The refusal counts the empty one, and the CONTRL gives the duplicate its own answer.
    const third = other.replaceAll("IC000113", "IC000114").replaceAll("QO-", "RO-");
    const partly = await received(`${empty}${other.slice(una.length)}${third.slice(una.length)}`);
    expect(last(partly)?.error).toMatchObject({
      code: "INTERCHANGE_RECEIVED_ALREADY",
      message: expect.stringContaining("interchange 2 was received already"),
    });
    const answers = (await contrls()).slice(-3).flatMap(({ reading }) => reading.acknowledgements);
    expect(answers.map((a) => [a.reference, a.code ?? null])).toEqual([
      ["IC000112", null],
      ["IC000113", "26"],
      ["IC000114", null],
    ]);
  });

  it("does not throw away an order without a reference that comes beside a known one (#921)", async () => {
    const directory = { agency: "UN", version: "D", release: "01B" };
    const severity = { MISSING_MANDATORY_ELEMENT: "warning" as const };
    const received = async (content: string) => {
      const id = await receive(new TextEncoder().encode(content), true, "01B", "production", {
        overrides: [{ directory, severity }],
      });
      return store.transitions.get(id) ?? [];
    };
    const text = (await read(ASKS)).toString("latin1");
    expect((await received(text)).some((move) => move.to === "validated")).toBe(true);
    const una = /^UNA.{6}\s*/.exec(text)?.[0] ?? "";
    const nameless = text.slice(una.length).replaceAll("IC000112", "").replaceAll("PO-", "QO-");
    const end = (await received(`${text}${nameless}`)).at(-1);
    expect([end?.to, end?.error?.code]).toEqual(["failed", "INTERCHANGE_RECEIVED_ALREADY"]);
  });

  it("claims the interchanges that a partner's rules let go without a recipient (#921)", async () => {
    const directory = { agency: "UN", version: "D", release: "01B" };
    const severity = { MISSING_MANDATORY_ELEMENT: "warning" as const };
    const text = (await read(ASKS)).toString("latin1");
    const nobody = text.replace(/^(UNB\+[^+]*\+[^+]*\+)[^+]*\+/m, "$1+");
    expect(nobody).not.toBe(text);
    const ends = [];
    // The same interchange twice, in other bytes the second time.
    for (const content of [nobody, `${nobody}\n`]) {
      const id = await receive(new TextEncoder().encode(content), true, "01B", "production", {
        overrides: [{ directory, severity }],
      });
      const moves = store.transitions.get(id) ?? [];
      ends.push(moves.some((move) => move.to === "validated") ? "validated" : moves.at(-1)?.to);
    }
    expect(ends).toEqual(["validated", "duplicate"]);
  });

  it("refuses an interchange that names no sender, whatever the partner's rules let through (#921)", async () => {
    const directory = { agency: "UN", version: "D", release: "01B" };
    const text = (await read(ASKS)).toString("latin1");
    const anonymous = text.replace(/^(UNB\+[^+]*\+)[^+]*\+/m, "$1+");
    expect(anonymous).not.toBe(text);
    const codes = [];
    for (const overrides of [
      [],
      [{ directory, severity: { MISSING_MANDATORY_ELEMENT: "warning" as const } }],
    ]) {
      const id = await receive(new TextEncoder().encode(anonymous), true, "01B", "production", {
        overrides,
      });
      const end = store.transitions.get(id)?.at(-1);
      codes.push([end?.from, end?.to, end?.error?.code, (await contrls()).length]);
    }
    // Without the rule, the check of the envelope says more: what is missing, and where. Neither
    // gets a CONTRL: nobody is named to send it to.
    expect(codes).toEqual([
      ["received", "failed", "MISSING_MANDATORY_ELEMENT", 0],
      ["received", "failed", "SENDER_NOT_PARTNER", 0],
    ]);
  });

  it("rejects, in the CONTRL, an interchange whose envelope is wrong, while the message fails", async () => {
    const damaged = new TextDecoder()
      .decode(await read(ASKS))
      .replace(/UNT\+(\d+)\+1'/, (_all, n) => `UNT+${Number(n) + 2}+1'`);
    const id = await receive(new TextEncoder().encode(damaged));
    expect(store.transitions.get(id)?.map((t) => `${t.from}>${t.to}`)).toEqual(["received>failed"]);
    const [first] = await contrls();
    expect(first?.reading.acknowledgements[0]?.outcome).not.toBe("accepted");
    expect(JSON.stringify(first?.reading.acknowledgements[0])).toContain('"29"');
  });

  it("rejects at once an interchange, or a message, whose reference is longer than the syntax allows (#693)", async () => {
    // 15 characters, where UNB and UNH have room for 14: the tables of the worker do too.
    const text = new TextDecoder().decode(await read(ASKS));
    for (const [from, to, code, where] of [
      [/IC000112/g, "IC0000000000112", "39", { code: "39", segment: "UNB" }],
      [/(UNH|UNT\+10)\+1(?=[+'])/g, "$1+M00000000000001", "39", { code: null }],
    ] as const) {
      const id = await receive(new TextEncoder().encode(text.replace(from, to)));
      expect(store.transitions.get(id)?.map((t) => `${t.from}>${t.to}`)).toEqual([
        "received>failed",
      ]);
      expect(store.transitions.get(id)?.[0]?.error).toMatchObject({ code: "VALUE_TOO_LONG" });
      const last = (await contrls()).at(-1);
      const [answer] = last?.reading.acknowledgements ?? [];
      expect(answer).toMatchObject({ outcome: "rejected", ...where });
      expect(JSON.stringify(answer)).toContain(`"${code}"`);
    }
  });

  it("takes an interchange whose date is written as the other syntax version writes it", async () => {
    // Nothing of the order depends on the date of the envelope: a warning, and no reason to refuse.
    const text = new TextDecoder().decode(await read(ASKS));
    expect(text).toContain("+301015:");
    const id = await receive(new TextEncoder().encode(text.replace("+301015:", "+20301015:")));
    expect(store.transitions.get(id)?.[1]?.to).toBe("validated");
    const [first] = await contrls();
    expect(first?.reading.acknowledgements).toMatchObject([{ outcome: "accepted" }]);
  });

  it("rejects the whole interchange when one of its messages is wrong, as the file is not processed (#540)", async () => {
    // Two orders; the second has no qualifier in its DTM. The worker takes a file whole or not at
    // all, so the CONTRL must not accept the first order: it would never reach the ERP.
    const text = new TextDecoder().decode(await read(ASKS));
    const message = text.slice(text.indexOf("UNH+"), text.indexOf("UNZ+"));
    const wrong = message
      .replace("UNH+1+", "UNH+2+")
      .replace("UNT+10+1'", "UNT+10+2'")
      .replace("DTM+137:", "DTM+:");
    const two = text.replace("UNZ+1+", `${wrong}UNZ+2+`);
    const id = await receive(new TextEncoder().encode(two));
    expect(store.transitions.get(id)?.map((t) => `${t.from}>${t.to}`)).toEqual([
      "received>parsed",
      "parsed>failed",
    ]);
    const [first, ...more] = await contrls();
    expect(more).toEqual([]);
    const [answer] = first?.reading.acknowledgements ?? [];
    expect(answer).toMatchObject({ reference: "IC000112", action: "4", outcome: "rejected" });
    // The message at fault says why; the other is rejected with the interchange, not accepted.
    expect(answer?.messages.map((m) => [m.reference, m.status])).toEqual([["2", "rejected"]]);
  });

  it("rejects the interchange of a file the flow does not read, though its syntax is right", async () => {
    // A valid ORDERS D.01B, to a flow of ORDERS D.96A: the file fails, so it is not accepted.
    const id = await receive(new Uint8Array(await read(ASKS)), true, "96A");
    expect(store.transitions.get(id)?.at(-1)?.error?.code).toBe("UNEXPECTED_MESSAGE");
    const [first] = await contrls();
    // The message is named, with 17: no agreement for a message of its type.
    expect(first?.reading.acknowledgements).toMatchObject([
      {
        reference: "IC000112",
        action: "4",
        outcome: "rejected",
        messages: [{ reference: "1", action: "4", code: "17" }],
      },
    ]);
  });

  it("rejects an interchange without a message with 32, lower level empty (#573)", async () => {
    const empty =
      "UNA:+.? 'UNB+UNOA:3+9520000000011:14+9520000000035:14+301015:0830+R1++++1'UNZ+0+R1'";
    const id = await receive(new TextEncoder().encode(empty));
    expect(store.transitions.get(id)?.map((t) => [t.to, t.error?.code])).toEqual([
      ["failed", "EMPTY_INTERCHANGE"],
    ]);
    const [first] = await contrls();
    expect(first?.reading.acknowledgements).toMatchObject([
      { reference: "R1", action: "4", outcome: "rejected", code: "32" },
    ]);
    // After an interchange with an order, in the same file: the file fails, both are rejected.
    const text = new TextDecoder().decode(await read(ASKS));
    const both = await receive(
      new TextEncoder().encode(`${text}${empty.replace("UNA:+.? '", "").replaceAll("R1", "R2")}`),
    );
    expect(store.transitions.get(both)?.at(-1)?.error?.code).toBe("EMPTY_INTERCHANGE");
    const answers = (await contrls()).slice(1).flatMap((c) => c.reading.acknowledgements);
    expect(answers.map((a) => [a.reference, a.action, a.code])).toEqual([
      ["IC000112", "4", null],
      ["R2", "4", "32"],
    ]);
  });

  it("rejects an interchange received again with 26, duplicate detected (#556)", async () => {
    const text = new TextDecoder().decode(await read(ASKS));
    await receive(new TextEncoder().encode(text));
    // Sent again, with another time in its UNB: a duplicate, not processed, and told so.
    const again = await receive(
      new TextEncoder().encode(text.replace("301015:0830", "301015:0835")),
    );
    expect(store.transitions.get(again)?.map((t) => t.to)).toEqual(["duplicate"]);
    const answers = (await contrls()).map((c) => c.reading.acknowledgements[0]);
    expect(answers.map((a) => [a?.reference, a?.action, a?.code])).toEqual([
      ["IC000112", "7", null],
      ["IC000112", "4", "26"],
    ]);
  });

  it("rejects a file that repeats one interchange among new ones: 26 for it, the file for the other", async () => {
    const text = new TextDecoder().decode(await read(ASKS));
    await receive(new TextEncoder().encode(text));
    const other = text.replace("UNA:+.? '\n", "").replaceAll("IC000112", "IC000113");
    const mixed = await receive(new TextEncoder().encode(`${text}${other}`));
    expect(store.transitions.get(mixed)?.map((t) => [t.to, t.error?.code])).toEqual([
      ["failed", "INTERCHANGE_RECEIVED_ALREADY"],
    ]);
    const answers = (await contrls()).slice(1).flatMap((c) => c.reading.acknowledgements);
    expect(answers.map((a) => [a.reference, a.action, a.code])).toEqual([
      ["IC000112", "4", "26"],
      ["IC000113", "4", null],
    ]);
  });

  it("sends no CONTRL for an interchange that is not from the partner of its endpoint", async () => {
    // The partner of the endpoint is not the company the interchange names as its sender.
    store.identifiers.set("1", [{ qualifier: "14", value: "9520000000059" }]);
    const id = await receive(new Uint8Array(await read(ASKS)));
    expect(await contrls()).toEqual([]);
    expect(store.transitions.get(id)?.map((t) => `${t.from}>${t.to}`)).toEqual(["received>failed"]);
    expect(store.transitions.get(id)?.[0]?.error?.code).toBe("SENDER_NOT_PARTNER");
  });

  it("sends no CONTRL either for a damaged file from another sender", async () => {
    store.identifiers.set("1", [{ qualifier: "14", value: "9520000000059" }]);
    // The same envelope fault as above, which alone would get a rejecting CONTRL.
    const damaged = new TextDecoder()
      .decode(await read(ASKS))
      .replace(/UNT\+(\d+)\+1'/, (_all, n) => `UNT+${Number(n) + 2}+1'`);
    const id = await receive(new TextEncoder().encode(damaged));
    expect(await contrls()).toEqual([]);
    expect(store.transitions.get(id)?.[0]?.error?.code).toBe("SENDER_NOT_PARTNER");
  });

  it("sends nothing to an interchange that does not ask, nor for a flow without an acknowledgement endpoint", async () => {
    await receive(
      new Uint8Array(await read("samples/edifact/valid/orders-d01b-s3-unoa-group.edi")),
    );
    await receive(new Uint8Array(await read(ASKS)), false);
    expect(await contrls()).toEqual([]);
  });
});
