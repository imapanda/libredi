import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  checkIntake,
  duplicateKeys,
  type Intake,
  type InterchangeIdentity,
  MemoryDuplicateStore,
} from "./duplicates.ts";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

const intake = (messageId: string, changes: Partial<Intake> = {}): Intake => ({
  messageId,
  environment: "production",
  direction: "inbound",
  partnerId: "7",
  contentSha256: SHA_A,
  interchanges: [],
  ...changes,
});

const interchange = (controlReference: string, sender = "9520000000011") => ({
  sender: { id: sender, qualifier: "14" },
  recipient: { id: "9520000000035", qualifier: "14" },
  controlReference,
});

describe("duplicateKeys", () => {
  it("gives a content key, and one key per interchange of the file", () => {
    const keys = duplicateKeys(
      intake("m1", { interchanges: [interchange("IC1"), interchange("IC2"), interchange("IC1")] }),
    );
    expect(keys.map((k) => k.kind)).toEqual(["content", "interchange", "interchange"]);
    expect(keys[0]?.value).toBe(`["production","inbound","7","${SHA_A}"]`);
  });

  it("tells apart what ADR 5 tells apart, and compares values as written", () => {
    const key = (changes: Partial<Intake>) => duplicateKeys(intake("m", changes))[0]?.value;
    const base = key({});
    expect(key({ environment: "test" })).not.toBe(base);
    expect(key({ direction: "outbound" })).not.toBe(base);
    expect(key({ partnerId: "8" })).not.toBe(base);
    expect(key({ partnerId: null })).not.toBe(base);
    expect(key({ contentSha256: SHA_A.toUpperCase() })).toBe(base);
    const ref = (i: InterchangeIdentity) =>
      duplicateKeys(intake("m", { interchanges: [i] }))[1]?.value;
    expect(ref(interchange("PO-1"))).not.toBe(ref(interchange("po-1")));
    expect(ref({ ...interchange("IC1"), sender: { id: "9520000000011" } })).not.toBe(
      ref(interchange("IC1")),
    );
  });

  it("cannot be fooled by a value that holds a separator", () => {
    const a = duplicateKeys(
      intake("m", {
        interchanges: [{ ...interchange("R"), sender: { id: 'A","14', qualifier: "" } }],
      }),
    );
    const b = duplicateKeys(
      intake("m", {
        interchanges: [{ ...interchange("R"), sender: { id: "A", qualifier: '14","' } }],
      }),
    );
    expect(a[1]?.value).not.toBe(b[1]?.value);
  });

  it("refuses a hash that is not one, and an interchange without its reference", () => {
    expect(() => duplicateKeys(intake("m", { contentSha256: "abc" }))).toThrow("is not a SHA-256");
    expect(() => duplicateKeys(intake("m", { interchanges: [interchange("")] }))).toThrow(
      "control reference",
    );
  });
});

describe("checkIntake", () => {
  it("flags a resend of the same content as a duplicate of the original, not processed", async () => {
    const store = new MemoryDuplicateStore();
    expect(await checkIntake(store, intake("m1"))).toEqual({ duplicate: false, state: "received" });
    expect(await checkIntake(store, intake("m2"))).toEqual({
      duplicate: true,
      state: "duplicate",
      duplicateOf: "m1",
      matches: [{ kind: "content", original: "m1" }],
    });
  });

  it("flags an interchange received again in another file", async () => {
    const store = new MemoryDuplicateStore();
    await checkIntake(store, intake("m1", { interchanges: [interchange("IC1")] }));
    const verdict = await checkIntake(
      store,
      intake("m2", { contentSha256: SHA_B, interchanges: [interchange("IC1")] }),
    );
    expect(verdict).toMatchObject({
      duplicate: true,
      duplicateOf: "m1",
      matches: [{ kind: "interchange", original: "m1" }],
    });
  });

  it("lets a message claim its interchanges once its file is read, and an intake be retried", async () => {
    const store = new MemoryDuplicateStore();
    expect((await checkIntake(store, intake("m1"))).duplicate).toBe(false);
    // After parsing: the same message, with its interchanges.
    expect(
      (await checkIntake(store, intake("m1", { interchanges: [interchange("IC1")] }))).duplicate,
    ).toBe(false);
    expect(
      (await checkIntake(store, intake("m1", { interchanges: [interchange("IC1")] }))).duplicate,
    ).toBe(false);
  });

  it("claims nothing for a duplicate, so that its other interchanges stay free", async () => {
    const store = new MemoryDuplicateStore();
    await checkIntake(store, intake("m1"));
    expect(
      (await checkIntake(store, intake("m2", { interchanges: [interchange("IC9")] }))).duplicate,
    ).toBe(true);
    expect(
      (
        await checkIntake(
          store,
          intake("m3", { contentSha256: SHA_B, interchanges: [interchange("IC9")] }),
        )
      ).duplicate,
    ).toBe(false);
  });

  it("keeps one original per key, whatever arrives at the same moment", async () => {
    const message = fc.record({
      content: fc.constantFrom(SHA_A, SHA_B, "c".repeat(64)),
      partner: fc.constantFrom("7", "8", null),
      references: fc.uniqueArray(fc.constantFrom("IC1", "IC2", "IC3", "IC4"), { maxLength: 2 }),
    });
    await fc.assert(
      fc.asyncProperty(fc.array(message, { minLength: 1, maxLength: 30 }), async (messages) => {
        const store = new MemoryDuplicateStore();
        const intakes = messages.map((m, i) =>
          intake(`m${i}`, {
            contentSha256: m.content,
            partnerId: m.partner,
            interchanges: m.references.map((r) => interchange(r)),
          }),
        );
        const verdicts = await Promise.all(intakes.map((i) => checkIntake(store, i)));
        const owners = new Map<string, string>();
        for (const [i, verdict] of verdicts.entries()) {
          const keys = duplicateKeys(intakes[i] as Intake);
          if (verdict.duplicate) {
            // A duplicate repeats an original on at least one key, and owns none.
            expect(verdict.duplicateOf).not.toBe(`m${i}`);
            expect(keys.some((k) => store.owner(k) === verdict.duplicateOf)).toBe(true);
            for (const k of keys) expect(store.owner(k)).not.toBe(`m${i}`);
          } else {
            for (const k of keys) {
              // An original owns all its keys, and no other original owns one of them.
              expect(store.owner(k)).toBe(`m${i}`);
              expect(owners.get(`${k.kind}:${k.value}`) ?? `m${i}`).toBe(`m${i}`);
              owners.set(`${k.kind}:${k.value}`, `m${i}`);
            }
          }
        }
        // The first message is always an original.
        expect(verdicts[0]?.duplicate).toBe(false);
      }),
    );
  });
});
