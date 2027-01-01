import { TEST_DATABASE_URL } from "@libredi/db/testing";
import { readContrl } from "@libredi/edifact";
import type { Job } from "@libredi/queue";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MOST_ACKNOWLEDGEMENTS_PER_FILE } from "../pipeline/handlers.ts";
import { createAlertSweep, parseAlertSettings } from "./alerts.ts";
import { PARTNER_GLN, PostgresPipeline } from "./testing.ts";

/*
 * Every way an acknowledgement goes wrong between two companies, on PostgreSQL: the CONTRLs a
 * partner sends for what Libredi delivered, and those Libredi sends for what it received. One test
 * for each case of the table "When an acknowledgement goes wrong" of services/worker/README.md.
 * acknowledgements.test.ts has the order of the jobs (#607) and the replays (#606). Fictitious data
 * only.
 */

const OURS = "9520000000035";
const OTHER_GLN = "9520000000028";
const HOUR = 3_600_000;

const bytes = (text: string) => new TextEncoder().encode(text);
const text = (file: Uint8Array) => new TextDecoder().decode(file);

/** A CONTRL as a partner writes it: what its UCI says of each interchange, and the segments after. */
const contrl = (
  reference: string,
  answers: readonly { to: string; action: string; segments?: string }[],
  sender = PARTNER_GLN,
) => {
  const body = answers.flatMap(({ to, action, segments = "" }) => [
    `UCI+${to}+${OURS}:14+${sender}:14+${action}'`,
    ...(segments === "" ? [] : segments.split("\n")),
  ]);
  return bytes(
    [
      `UNB+UNOA:3+${sender}:14+${OURS}:14+301021:0900+${reference}'`,
      "UNH+1+CONTRL:D:3:UN'",
      ...body,
      `UNT+${body.length + 2}+1'`,
      `UNZ+1+${reference}'`,
      "",
    ].join("\n"),
  );
};

/** The alerts of the test environment: a CONTRL is waited for 4 hours. */
const ALERTS = parseAlertSettings({
  consoleUrl: "https://libredi.example.com",
  environments: {
    test: {
      failed: true,
      stuckAfterMinutes: null,
      acknowledgementWithinMinutes: 240,
      channels: [{ type: "email", to: ["edi-team@example.com"], endpoint: "alerts-mail" }],
    },
  },
});

/** The alerts sent by one sweep at `now`: the subject of each mail, in order. */
async function sweep(pipeline: PostgresPipeline, now: Date): Promise<string[]> {
  const before = await alerts(pipeline);
  const handler = createAlertSweep({
    settings: ALERTS,
    archive: pipeline.archive,
    log: () => undefined,
    now: () => now,
  });
  const client = await pipeline.worker.connect();
  try {
    await client.query("BEGIN");
    await handler({ type: "alerts.sweep", environment: "test" } as Job, client);
    await client.query("COMMIT");
  } finally {
    client.release();
  }
  return (await alerts(pipeline)).slice(before.length);
}
const alerts = async (pipeline: PostgresPipeline): Promise<string[]> =>
  (
    await pipeline.owner.query(
      `SELECT message -> 'payload' ->> 'subject' AS subject FROM pgmq.q_connectors_deliver
        WHERE message -> 'payload' ->> 'endpoint' = 'alerts-mail' ORDER BY msg_id`,
    )
  ).rows.map((row) => row.subject);

describe.skipIf(TEST_DATABASE_URL === "")("what a partner answers, when it goes wrong", () => {
  let pipeline: PostgresPipeline;
  beforeAll(async () => {
    pipeline = await PostgresPipeline.open();
  }, 30_000);
  afterAll(() => pipeline?.close());

  /** A despatch delivered to the partner: its message, and the reference of its interchange. */
  const delivered = async () => {
    const id = await pipeline.receive(pipeline.despatches, await pipeline.despatch());
    await pipeline.run();
    await pipeline.result(id, "delivered");
    return { id, reference: await referenceOf(id) };
  };
  const referenceOf = async (id: string): Promise<string> =>
    (
      await pipeline.owner.query(
        "SELECT control_reference FROM api.interchanges WHERE message_id = $1",
        [id],
      )
    ).rows[0].control_reference;
  let sent = 0;
  const answer = async (answers: Parameters<typeof contrl>[1]) => {
    const id = await pipeline.receive(pipeline.orders, contrl(`CT${++sent}`, answers));
    await pipeline.run();
    return id;
  };
  /** Whether the metrics count the message among those that wait for a CONTRL. */
  const awaited = async (id: string): Promise<boolean> =>
    (
      await pipeline.owner.query(
        "SELECT acknowledgement_awaited_since IS NOT NULL AS awaited FROM api.interchanges WHERE message_id = $1",
        [id],
      )
    ).rows[0].awaited;
  const last = async (id: string) => (await pipeline.acknowledgements(id)).at(-1);

  it("keeps with the message who acknowledged it, with which file, as long as the message", async () => {
    const { id, reference } = await delivered();
    expect(await awaited(id)).toBe(true);
    const read = await answer([{ to: reference, action: "7" }]);
    expect(await awaited(id)).toBe(false);
    expect(await pipeline.acknowledgements(id)).toMatchObject([
      {
        role: "acknowledgement-received",
        interchange: reference,
        outcome: "accepted",
        contrl: read,
        applied: true,
      },
    ]);
    // Retention removes the CONTRL first, which was received for itself: its file stays.
    await pipeline.owner.query("DELETE FROM api.messages WHERE id = $1", [read]);
    const [kept] = await pipeline.acknowledgements(id);
    expect(kept).toMatchObject({ outcome: "accepted", contrl: null });
    const { rows } = await pipeline.owner.query(
      "SELECT file_name FROM api.message_files WHERE message_id = $1 AND sha256 = decode($2, 'hex')",
      [id, kept?.["sha256"]],
    );
    expect(rows).toHaveLength(1);
  });

  it("matches nothing in another environment, nor of another partner", async () => {
    const { id, reference } = await delivered();
    const production = await pipeline.insert("environments", {
      key: "production",
      name: "Production",
    });
    const there = { environment_id: production };
    const same = await pipeline.insert("partners", { ...there, name: "Sample Retail" });
    await pipeline.insert("partner_identifiers", {
      ...there,
      partner_id: same,
      scheme: "gln",
      qualifier: "14",
      value: PARTNER_GLN,
    });
    const test = (await pipeline.owner.query("SELECT id FROM api.environments WHERE key = 'test'"))
      .rows[0].id;
    const other = await pipeline.insert("partners", { environment_id: test, name: "Other Retail" });
    await pipeline.insert("partner_identifiers", {
      environment_id: test,
      partner_id: other,
      scheme: "gln",
      qualifier: "14",
      value: OTHER_GLN,
    });
    const accepts = [{ to: reference, action: "7" }];
    const flow = async (environment: string, partner: string) =>
      pipeline.insert("flows", {
        environment_id: environment,
        partner_id: partner,
        name: "answers",
        direction: "inbound",
        message_type: "CONTRL",
        message_version: "D.3",
        settings: "{}",
      });
    const elsewhere = [
      await pipeline.receive(await flow(production, same), contrl("CT900", accepts), {
        environment: production,
        partner: same,
      }),
      await pipeline.receive(await flow(test, other), contrl("CT901", accepts, OTHER_GLN), {
        partner: other,
      }),
    ];
    await pipeline.run();
    for (const stranger of elsewhere) {
      expect(await pipeline.message(stranger)).toMatchObject({
        state: "failed",
        code: "CONTRL_NOT_MATCHED",
        text: expect.stringContaining("no interchange sent to this partner has this reference"),
      });
    }
    expect((await pipeline.message(id)).state).toBe("delivered");
    expect(await pipeline.acknowledgements(id)).toEqual([]);
  });

  it("applies the answers it can, and fails for the one it cannot", async () => {
    const first = await delivered();
    const second = await delivered();
    const read = await answer([
      { to: first.reference, action: "7" },
      { to: "IC999999", action: "7" },
      { to: second.reference, action: "4" },
    ]);
    expect((await pipeline.message(first.id)).state).toBe("acknowledged");
    expect((await pipeline.message(second.id)).code).toBe("CONTRL_REJECTED");
    const { state, text: why } = await pipeline.message(read);
    expect(state).toBe("failed");
    expect(why).toContain("interchange IC999999: no interchange sent to this partner");
    expect(why).not.toContain(`interchange ${first.reference}`);
  });

  it("changes nothing for the same answer under another reference, and keeps both", async () => {
    const { id, reference } = await delivered();
    await answer([{ to: reference, action: "7" }]);
    const before = await pipeline.history(id);
    const again = await answer([{ to: reference, action: "7" }]);
    expect((await pipeline.message(again)).state).toBe("acknowledged");
    expect(await pipeline.history(id)).toEqual(before);
    expect((await pipeline.acknowledgements(id)).map((a) => [a["outcome"], a["applied"]])).toEqual([
      ["accepted", true],
      ["accepted", true],
    ]);
  });

  it.each([
    {
      what: "one message of an accepted interchange",
      segments: "UCM+1+DESADV:D:96A:UN:EAN007+4+13+UNT'",
      outcome: "partially_rejected",
      says: "The partner rejected 1 message of interchange",
    },
    {
      what: "one segment, and a data element of it",
      segments: "UCM+1+DESADV:D:96A:UN:EAN007+4'\nUCS+5'\nUCD+12+3:1'",
      outcome: "partially_rejected",
      says: "segment 5: ",
    },
  ])("fails the message when the partner rejects $what", async ({ segments, outcome, says }) => {
    const { id, reference } = await delivered();
    const read = await answer([{ to: reference, action: "7", segments }]);
    // The CONTRL itself was read, and says all there is to say: it waits for nobody.
    expect((await pipeline.message(read)).state).toBe("acknowledged");
    const { state, code, text: why } = await pipeline.message(id);
    expect([state, code]).toEqual(["failed", "CONTRL_REJECTED"]);
    expect(await awaited(id)).toBe(false);
    expect(why).toContain(says);
    expect(await last(id)).toMatchObject({ outcome, applied: true });
  });

  it("does not take a rejection that comes after an acceptance, and tells a person", async () => {
    const { id, reference } = await delivered();
    await answer([{ to: reference, action: "7" }]);
    const contrary = await answer([{ to: reference, action: "4" }]);
    expect((await pipeline.message(id)).state).toBe("acknowledged");
    expect(await pipeline.message(contrary)).toMatchObject({
      state: "failed",
      code: "CONTRL_NOT_MATCHED",
      text: expect.stringContaining("acknowledged already, and this CONTRL rejects it"),
    });
    // The message shows both answers.
    expect(await last(id)).toMatchObject({
      outcome: "rejected",
      applied: false,
      contrl: contrary,
    });
    expect(await sweep(pipeline, new Date())).toContainEqual(
      expect.stringContaining("failed (CONTRL_NOT_MATCHED)"),
    );
  });

  it("takes one of two contrary answers read at the same moment, never both", async () => {
    const { id, reference } = await delivered();
    const files = ["7", "4"].map((action) =>
      contrl(`CT${++sent}`, [{ to: reference, action }]),
    ) as [Uint8Array, Uint8Array];
    const both = [
      await pipeline.receive(pipeline.orders, files[0]),
      await pipeline.receive(pipeline.orders, files[1]),
    ];
    // Two replicas, one job each.
    await Promise.all([pipeline.run({ batch: 1 }), pipeline.run({ batch: 1 })]);
    const states = await Promise.all(both.map(async (m) => (await pipeline.message(m)).state));
    expect(states.sort()).toEqual(["acknowledged", "failed"]);
    const codes = await Promise.all(both.map(async (m) => (await pipeline.message(m)).code));
    expect(codes.filter((code) => code !== null)).toEqual(["CONTRL_NOT_MATCHED"]);
    const answers = await pipeline.acknowledgements(id);
    expect(answers.map((a) => a["applied"]).sort()).toEqual([false, true]);
    const taken = answers.find((a) => a["applied"] === true)?.["outcome"];
    expect((await pipeline.message(id)).state).toBe(
      taken === "accepted" ? "acknowledged" : "failed",
    );
  });

  it("waits for the answer after one that says only that the interchange was received", async () => {
    const { id, reference } = await delivered();
    await answer([{ to: reference, action: "8" }]);
    expect((await pipeline.message(id)).state).toBe("delivered");
    expect(await awaited(id)).toBe(true);
    expect(await last(id)).toMatchObject({ outcome: "received", applied: true });
    await answer([{ to: reference, action: "7" }]);
    expect((await pipeline.message(id)).state).toBe("acknowledged");
  });

  it.each([
    ["the interchange", { action: "9" }],
    ["a message", { action: "7", segments: "UCM+1+DESADV:D:96A:UN:EAN007+9'" }],
  ])("accepts nothing on an action code it does not know, of %s", async (_what, said) => {
    const { id, reference } = await delivered();
    const read = await answer([{ to: reference, ...said }]);
    expect((await pipeline.message(id)).state).toBe("delivered");
    expect(await pipeline.message(read)).toMatchObject({
      state: "failed",
      text: expect.stringContaining("does not say whether it is accepted"),
    });
    expect(await last(id)).toMatchObject({ outcome: "unknown", applied: false, contrl: read });
  });

  it("applies what it reads of a damaged CONTRL, and fails for the rest, which is lost", async () => {
    const { id, reference } = await delivered();
    const other = await delivered();
    const whole = text(contrl(`CT${++sent}`, [{ to: reference, action: "7" }]));
    const cut = text(contrl(`CT${++sent}`, [{ to: other.reference, action: "4" }])).slice(0, -30);
    const read = await pipeline.receive(pipeline.orders, bytes(whole + cut));
    await pipeline.run();
    expect((await pipeline.message(id)).state).toBe("acknowledged");
    expect(await pipeline.message(read)).toMatchObject({
      state: "failed",
      code: "CONTRL_INCOMPLETE",
    });
    // With an answer that matches nothing before the damage, both are said.
    const stray = text(contrl(`CT${++sent}`, [{ to: "IC999998", action: "7" }]));
    const both = await pipeline.receive(pipeline.orders, bytes(stray + cut));
    await pipeline.run();
    const { code, text: why } = await pipeline.message(both);
    expect(code).toBe("CONTRL_INCOMPLETE");
    expect(why).toContain("what comes after is lost");
    expect(why).toContain("interchange IC999998: no interchange sent");
  });

  it("fails at once for a reference the database can hold in no text", async () => {
    const { id, reference } = await delivered();
    const read = await answer([
      { to: `IC\u0000${reference}`, action: "7" },
      { to: reference, action: "4", segments: "UCM+1\u0000+DESADV:D:96A:UN:EAN007+4+13'" },
    ]);
    const { state, code, text: why } = await pipeline.message(read);
    expect([state, code]).toEqual(["failed", "CONTRL_NOT_MATCHED"]);
    expect(why).toContain(`interchange IC?${reference}: no interchange sent`);
    // The rejection beside it is not lost.
    expect((await pipeline.message(id)).text).toContain("Message 1?: ");
  });

  it("says that retention may have removed what a very late CONTRL answers", async () => {
    const { id, reference } = await delivered();
    await pipeline.owner.query("DELETE FROM api.messages WHERE id = $1", [id]);
    expect(await pipeline.message(await answer([{ to: reference, action: "7" }]))).toMatchObject({
      state: "failed",
      code: "CONTRL_NOT_MATCHED",
      text: expect.stringContaining("or retention removed it since"),
    });
  });

  it("alerts once on a partner that never answers, and no more once it does", async () => {
    const { id, reference } = await delivered();
    await sweep(pipeline, new Date());
    const waits = `message ${reference} with Sample Retail was delivered at`;
    const later = (hours: number) => new Date(Date.now() + hours * HOUR);
    const about = (subjects: string[]) => subjects.filter((subject) => subject.includes(waits));
    expect(about(await sweep(pipeline, later(3)))).toEqual([]);
    expect(about(await sweep(pipeline, later(5)))).toHaveLength(1);
    // Every sweep after, a day or a week later: once is enough.
    expect(about(await sweep(pipeline, later(6)))).toEqual([]);
    expect(about(await sweep(pipeline, later(30)))).toEqual([]);
    await answer([{ to: reference, action: "7" }]);
    expect((await pipeline.message(id)).state).toBe("acknowledged");
    const { rows } = await pipeline.owner.query(
      "SELECT id FROM api.worker_alert_messages('test', $1, true, NULL, $2) WHERE id = $3",
      [later(-24), later(1), id],
    );
    expect(rows).toEqual([]);
  });

  it("waits for nothing from a partner that was asked for no CONTRL, and takes one that comes (#653)", async () => {
    const asks = (value: string) =>
      pipeline.owner.query(
        "UPDATE api.flows SET settings = jsonb_set(settings, '{envelope,acknowledgementRequest}', $1::jsonb) WHERE id = $2",
        [value, pipeline.despatches],
      );
    await asks("false");
    const silent = await delivered();
    await asks("true");
    const asked = await delivered();
    const recorded = async (id: string) =>
      (
        await pipeline.owner.query(
          "SELECT acknowledgement_requested FROM api.interchanges WHERE message_id = $1",
          [id],
        )
      ).rows[0].acknowledgement_requested;
    expect([await recorded(silent.id), await recorded(asked.id)]).toEqual([false, true]);
    expect([await awaited(silent.id), await awaited(asked.id)]).toEqual([false, true]);
    // What each interchange asks is known from the database: the files are not read.
    const stored = new Map(pipeline.archive.objects);
    pipeline.archive.objects.clear();
    try {
      const subjects = await sweep(pipeline, new Date(Date.now() + 5 * HOUR));
      expect(subjects.some((subject) => subject.includes(`message ${asked.reference} with`))).toBe(
        true,
      );
      expect(subjects.some((subject) => subject.includes(`message ${silent.reference} with`))).toBe(
        false,
      );
    } finally {
      for (const [key, value] of stored) pipeline.archive.objects.set(key, value);
    }
    await answer([{ to: silent.reference, action: "7" }]);
    expect((await pipeline.message(silent.id)).state).toBe("acknowledged");
  });

  it("acknowledges an interchange and its replay each by its own CONTRL", async () => {
    const original = await delivered();
    const replay = await pipeline.replay(original.id);
    await pipeline.run();
    await pipeline.result(replay, "delivered");
    const second = await referenceOf(replay);
    expect(second).not.toBe(original.reference);
    await answer([{ to: second, action: "7" }]);
    expect((await pipeline.message(original.id)).state).toBe("delivered");
    await answer([{ to: original.reference, action: "4" }]);
    expect((await pipeline.message(replay)).state).toBe("acknowledged");
    expect((await pipeline.message(original.id)).code).toBe("CONTRL_REJECTED");
  });

  it("fails an APERAK as a message the flow does not read: no interchange is acknowledged by it", async () => {
    const { id, reference } = await delivered();
    const aperak = bytes(
      [
        `UNB+UNOA:3+${PARTNER_GLN}:14+${OURS}:14+301021:0900+AP000001'`,
        "UNH+1+APERAK:D:96A:UN'",
        `BGM+12+${reference}+9'`,
        "UNT+3+1'",
        "UNZ+1+AP000001'",
        "",
      ].join("\n"),
    );
    const read = await pipeline.receive(pipeline.orders, aperak);
    await pipeline.run();
    expect(await pipeline.message(read)).toMatchObject({
      state: "failed",
      code: "UNEXPECTED_MESSAGE",
    });
    expect((await pipeline.message(id)).state).toBe("delivered");
  });
});

describe.skipIf(TEST_DATABASE_URL === "")(
  "the CONTRL sent to a partner, when it goes wrong",
  () => {
    let pipeline: PostgresPipeline;
    beforeAll(async () => {
      pipeline = await PostgresPipeline.open();
    }, 30_000);
    afterAll(() => pipeline?.close());

    const receive = async (file: Uint8Array) => {
      const id = await pipeline.receive(pipeline.orders, file);
      await pipeline.run();
      return id;
    };
    const said = async (id: string) =>
      (await pipeline.contrls(id)).flatMap((file) => readContrl(file).acknowledgements);

    /** An order, its interchange changed as `change` says. */
    const order = async (reference: string, change: (text: string) => string = (same) => same) =>
      bytes(change(text(await pipeline.order(reference))));

    it.each([
      {
        level: "a character its syntax does not allow",
        change: (edi: string) => edi.replace("SAMPLE JUICE", "sample juice"),
        code: "21",
      },
      {
        level: "the count of the interchange",
        change: (edi: string) => edi.replace(/UNZ\+1\+/, "UNZ+2+"),
        code: "29",
        uci: true,
      },
      {
        level: "the count of a message",
        change: (edi: string) => edi.replace(/UNT\+27\+/, "UNT+28+"),
        code: "29",
      },
      {
        level: "a segment that is missing",
        change: (edi: string) => edi.replace(/BGM[^']*'\n/, "").replace("UNT+27+", "UNT+26+"),
        code: "13",
      },
      {
        level: "a data element that is missing",
        change: (edi: string) => edi.replace("DTM+137:20301015:102", "DTM+:20301015:102"),
        code: "13",
      },
      {
        level: "a message of another type than agreed",
        change: (edi: string) =>
          edi
            .replace("ORDERS:D:96A:UN:LBR001", "ORDERS:D:01B:UN:LBR001")
            .replace("IMD+F++", "IMD+F++"),
        code: "17",
      },
      {
        level: "an interchange without a message",
        change: (edi: string) =>
          edi.replace(/UNH\+[\s\S]*UNT\+27\+1'\n/, "").replace("UNZ+1+", "UNZ+0+"),
        code: "32",
        uci: true,
      },
    ])("rejects $level, with the code that says so", async ({ change, code, uci = false }) => {
      const reference = `IC00${code}${uci ? "1" : "0"}${Math.floor(Math.random() * 1000)}`;
      const id = await receive(await order(reference, change));
      expect((await pipeline.message(id)).state).toBe("failed");
      const [given, ...more] = await said(id);
      expect(more).toEqual([]);
      expect(given).toMatchObject({ reference, outcome: "rejected" });
      const codes = [
        given?.code,
        ...(given?.messages ?? []).flatMap((m) => [
          m.code,
          ...m.segmentErrors.flatMap((s) => [s.code, ...s.elements.map((e) => e.code)]),
        ]),
      ];
      expect(codes).toContain(code);
      expect(given?.code === code).toBe(uci);
      expect(await pipeline.acknowledgements(id)).toMatchObject([
        { interchange: reference, position: 1, outcome: "rejected", delivered: false, code: null },
      ]);
    });

    it("answers the same interchange sent twice, in two files read at the same moment, once each way", async () => {
      const edi = await order("IC000700");
      const again = bytes(text(edi).replace("301015:0830", "301015:0831"));
      const both = [
        await pipeline.receive(pipeline.orders, edi),
        await pipeline.receive(pipeline.orders, again),
      ];
      await Promise.all([pipeline.run({ batch: 1 }), pipeline.run({ batch: 1 })]);
      const states = await Promise.all(both.map(async (id) => (await pipeline.message(id)).state));
      expect(states.sort()).toEqual(["duplicate", "mapped"]);
      const answers = (await Promise.all(both.map(said))).flat();
      expect(answers.map((a) => [a.reference, a.outcome, a.code]).sort()).toEqual([
        ["IC000700", "accepted", null],
        ["IC000700", "rejected", "26"],
      ]);
    });

    it("is written once, whatever stops the step after: one file, one number", async () => {
      const id = await pipeline.receive(pipeline.orders, await order("IC000701"));
      const number = async () =>
        (await pipeline.owner.query("SELECT max(next_value) AS n FROM api.reference_counters"))
          .rows[0].n;
      const before = Number(await number());
      // The replica dies after the CONTRL is written, before the step commits: nothing of it stays.
      const died = new Error("the replica died");
      const record = pipeline.store.recordAcknowledgementsSent.bind(pipeline.store);
      pipeline.store.recordAcknowledgementsSent = async (...given) => {
        await record(...given);
        throw died;
      };
      try {
        await pipeline.run();
      } finally {
        pipeline.store.recordAcknowledgementsSent = record;
      }
      expect((await pipeline.message(id)).state).toBe("received");
      expect(await pipeline.contrls(id)).toEqual([]);
      expect(Number(await number())).toBe(before);
      // Read again, twice: the job of a step that is done does nothing.
      await pipeline.owner.query("UPDATE pgmq.q_messages SET vt = now()");
      await pipeline.run();
      const { rows } = await pipeline.owner.query(
        "SELECT encode(file_sha256, 'hex') AS sha FROM api.messages WHERE id = $1",
        [id],
      );
      await pipeline.send("messages", "message.parse", id, { fileSha256: rows[0].sha });
      await pipeline.run();
      expect(await said(id)).toHaveLength(1);
      expect(Number(await number())).toBe(before + 1);
    });

    it("is written for a bounded number of interchanges of a file, which is refused past it", async () => {
      const edi = text(await pipeline.order("IC000705"));
      const of = (count: number, from: number) =>
        bytes(
          Array.from({ length: count }, (_, i) =>
            edi.replaceAll("IC000705", `IC7${String(from + i).padStart(5, "0")}`),
          ).join(""),
        );
      const most = await receive(of(MOST_ACKNOWLEDGEMENTS_PER_FILE, 0));
      expect((await pipeline.message(most)).state).toBe("mapped");
      expect(await pipeline.acknowledgements(most)).toHaveLength(MOST_ACKNOWLEDGEMENTS_PER_FILE);
      const over = await receive(of(MOST_ACKNOWLEDGEMENTS_PER_FILE + 1, 10_000));
      expect(await pipeline.message(over)).toMatchObject({
        state: "failed",
        code: "TOO_MANY_ACKNOWLEDGEMENTS",
        text: expect.stringContaining("501 interchanges of the file ask"),
      });
      expect(await pipeline.contrls(over)).toEqual([]);
      expect(await pipeline.acknowledgements(over)).toEqual([]);
    }, 60_000);

    it("is refused by the database when it would be a second one for an interchange", async () => {
      const id = await receive(await order("IC000702"));
      const [first] = await pipeline.acknowledgements(id);
      await expect(
        pipeline.store.recordAcknowledgementsSent(pipeline.owner, id, [
          {
            sha256: "ab".repeat(32),
            size: 10,
            name: "other.contrl.edi",
            position: 1,
            interchange: "IC000702",
            outcome: "rejected",
            reference: "CT999",
          },
        ]),
      ).rejects.toThrow("acknowledgements_sent_once");
      expect(await pipeline.acknowledgements(id)).toEqual([first]);
    });

    it("tells a person when it does not reach the partner, and nobody once it does", async () => {
      const id = await receive(await order("IC000703"));
      const [file] = (await pipeline.deliveries(id)).filter((d) => d.endpoint === "partner-in");
      const result = async (
        outcome: "delivered" | "failed",
        message = "The server refused the password.",
      ) => {
        await pipeline.send("worker_events", "transport.result", id, {
          deliveryId: "1",
          archiveSha256: file?.archiveSha256,
          outcome,
          at: new Date().toISOString(),
          attempt: 1,
          ...(outcome === "failed" ? { error: { code: "REFUSED", message } } : {}),
        });
        await pipeline.events();
      };
      const subject =
        "[Libredi] Test: message IC000703 with Sample Retail: its acknowledgement (CONTRL) did not reach the partner (REFUSED).";
      // The longest error that the contract of the results allows, in its longest form.
      await result("failed", "\u0001".repeat(2000));
      // The order goes on to the ERP: only the partner does not know.
      expect((await pipeline.message(id)).state).toBe("mapped");
      expect(await pipeline.acknowledgements(id)).toMatchObject([
        { delivered: false, code: "REFUSED" },
      ]);
      expect(await sweep(pipeline, new Date())).toContain(subject);
      expect(await sweep(pipeline, new Date(Date.now() + HOUR))).not.toContain(subject);
      // Sent again from the dead-letter queue: the same file, delivered, whatever is told after.
      await result("delivered");
      await result("failed");
      expect(await pipeline.acknowledgements(id)).toMatchObject([{ delivered: true, code: null }]);
      const { rows } = await pipeline.owner.query(
        "SELECT id FROM api.worker_undelivered_acknowledgements('test', now() - interval '1 day')",
      );
      expect(rows).toEqual([]);
    });

    it("goes with its message when retention removes it, the file too", async () => {
      const id = await receive(await order("IC000704"));
      const [{ sha256 } = {}] = await pipeline.acknowledgements(id);
      await pipeline.result(id, "delivered");
      await pipeline.owner.query(
        "UPDATE api.messages SET received_at = now() - interval '400 days' WHERE id = $1",
        [id],
      );
      await pipeline.owner.query(
        "SELECT * FROM api.worker_retention_apply('test', 'P90D', '{}', '{}', 100)",
      );
      expect(await pipeline.message(id)).toBeUndefined();
      const { rows } = await pipeline.owner.query(
        "SELECT sha256 FROM worker.archive_removals WHERE sha256 = $1",
        [sha256],
      );
      expect(rows).toEqual([{ sha256 }]);
    });
  },
);
