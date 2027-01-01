import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { FilesystemArchive } from "./filesystem.ts";
import { MemoryArchive } from "./memory.ts";
import {
  type ArchivedRecord,
  addDuration,
  applyRetention,
  DEFAULT_RETENTION,
  formatRetentionPlan,
  loadRetentionPolicy,
  planRetention,
  RetentionPolicyError,
} from "./retention.ts";

const contract = (path: string): unknown =>
  JSON.parse(
    readFileSync(new URL(`../../../contracts/retention/${path}`, import.meta.url), "utf8"),
  );
const encoder = new TextEncoder();
const NOW = new Date("2040-01-01T00:00:00Z");

const problems = (document: unknown): readonly string[] => {
  try {
    loadRetentionPolicy(document);
  } catch (error) {
    if (error instanceof RetentionPolicyError) return error.problems;
    throw error;
  }
  return [];
};

describe("the retention policy", () => {
  it("follows its schema, and so does the example", () => {
    const ajv = new Ajv2020({ strict: true, allErrors: true });
    const validate = ajv.compile(contract("retention.schema.json") as object);
    const example = contract("examples/retention.json");
    expect(validate(example)).toBe(true);
    expect(problems(example)).toEqual([]);
    const broken = [
      { schemaVersion: 1, environments: { production: { default: "10 years" } } },
      { schemaVersion: 1, environments: { production: { default: "P0Y" } } },
      { schemaVersion: 1, environments: { production: { documents: { invoice: "P1W" } } } },
      { schemaVersion: 1, environments: { Production: {} } },
      { schemaVersion: 1, environments: { production: { keep: "P1Y" } } },
      { schemaVersion: 2, environments: {} },
      { schemaVersion: 1 },
    ];
    for (const document of broken) {
      expect(validate(document), JSON.stringify(document)).toBe(false);
      expect(problems(document), JSON.stringify(document)).not.toEqual([]);
    }
  });

  it("fills in the defaults of Libredi for what it does not say", () => {
    expect(loadRetentionPolicy({ schemaVersion: 1, environments: {} })).toEqual(DEFAULT_RETENTION);
    const policy = loadRetentionPolicy({
      schemaVersion: 1,
      environments: { production: { documents: { order: "P5Y" } }, staging: { default: "P1M" } },
    });
    expect(policy.environments).toEqual({
      production: { default: "P6Y", documents: { invoice: "P10Y", order: "P5Y" } },
      test: { default: "P90D" },
      staging: { default: "P1M" },
    });
    expect(
      problems({ schemaVersion: 1, environments: { production: { documents: { "a b": "P1Y" } } } }),
    ).toEqual(["environments.production.documents: a b is not a document type"]);
  });

  it("counts durations on the calendar, in UTC", () => {
    expect(addDuration(new Date("2028-02-29T10:00:00Z"), "P1Y").toISOString()).toBe(
      "2029-03-01T10:00:00.000Z",
    );
    expect(addDuration(new Date("2030-01-31T00:00:00Z"), "P1M").toISOString()).toBe(
      "2030-03-03T00:00:00.000Z",
    );
    expect(addDuration(new Date("2030-12-31T23:00:00Z"), "P1D").toISOString()).toBe(
      "2031-01-01T23:00:00.000Z",
    );
    expect(() => addDuration(new Date(), "P1W")).toThrow("is not a duration");
  });
});

describe("planning retention", () => {
  const sha = (text: string) =>
    import("node:crypto").then(({ createHash }) => createHash("sha256").update(text).digest("hex"));

  it("removes a file only when every record that refers to it is past its retention", async () => {
    const [oldOrder, oldInvoice, shared, held, recent, unknown] = await Promise.all(
      ["old order", "old invoice", "shared", "held", "recent", "unknown"].map(sha),
    );
    const records: ArchivedRecord[] = [
      // Production: 6 years for an order, 10 for an invoice.
      {
        sha256: oldOrder as string,
        environment: "production",
        documentType: "order",
        archivedAt: "2033-06-01T00:00:00+02:00",
      },
      {
        sha256: oldInvoice as string,
        environment: "production",
        documentType: "invoice",
        archivedAt: "2033-06-01T00:00:00Z",
      },
      // The same file, by a message past its retention and one that is not.
      { sha256: shared as string, environment: "production", archivedAt: "2030-01-01T00:00:00Z" },
      {
        sha256: shared as string,
        environment: "production",
        documentType: "invoice",
        archivedAt: "2031-01-01T00:00:00Z",
      },
      {
        sha256: held as string,
        environment: "test",
        archivedAt: "2030-01-01T00:00:00Z",
        legalHold: true,
      },
      { sha256: recent as string, environment: "test", archivedAt: "2039-12-01T00:00:00Z" },
      { sha256: unknown as string, environment: "sandbox", archivedAt: "2000-01-01T00:00:00Z" },
    ];
    const plan = planRetention(DEFAULT_RETENTION, records, NOW);
    expect(plan.removals).toEqual([
      { sha256: oldOrder, records: 1, expiredAt: "2039-05-31T22:00:00.000Z" },
    ]);
    expect(plan.kept).toBe(5);
    expect(plan.environments).toEqual({
      production: { records: 4, expired: 2, onHold: 0 },
      test: { records: 2, expired: 1, onHold: 1 },
      sandbox: { records: 1, expired: 0, onHold: 0 },
    });
    expect(plan.warnings).toEqual([
      "Environment sandbox has no retention policy: its files are kept.",
    ]);

    const later = planRetention(DEFAULT_RETENTION, records, new Date("2045-01-01T00:00:00Z"));
    expect(later.removals.map((removal) => removal.sha256).sort()).toEqual(
      [oldOrder, oldInvoice, shared, recent].sort(),
    );
    expect(later.removals.find((removal) => removal.sha256 === shared)).toMatchObject({
      records: 2,
    });
  });

  it("says which files a policy without a default does not cover", () => {
    const policy = loadRetentionPolicy({
      schemaVersion: 1,
      environments: { staging: { documents: { invoice: "P1Y" } } },
    });
    const records: ArchivedRecord[] = [
      {
        sha256: "a".repeat(64),
        environment: "staging",
        documentType: "order",
        archivedAt: "2030-01-01",
      },
      { sha256: "b".repeat(64), environment: "staging", archivedAt: "2030-01-01" },
      {
        sha256: "c".repeat(64),
        environment: "staging",
        documentType: "invoice",
        archivedAt: "2030-01-01",
      },
    ];
    const plan = planRetention(policy, records, NOW);
    expect(plan.removals.map((removal) => removal.sha256)).toEqual(["c".repeat(64)]);
    expect(plan.warnings).toEqual([
      "Environment staging has no retention for files of no document and no default: they are kept.",
      "Environment staging has no retention for order documents and no default: they are kept.",
    ]);
  });

  it("warns when a policy keeps documents less than the defaults", () => {
    const policy = loadRetentionPolicy({
      schemaVersion: 1,
      environments: { production: { default: "P2Y", documents: { invoice: "P5Y" } } },
    });
    expect(planRetention(policy, [], NOW).warnings).toEqual([
      "In production, other documents are kept P2Y, less than the default P6Y: check that the law allows it.",
      "In production, invoice documents are kept P5Y, less than the default P10Y: check that the law allows it.",
    ]);
  });

  it("refuses a record it cannot read", () => {
    expect(() =>
      planRetention(
        DEFAULT_RETENTION,
        [{ sha256: "x", environment: "test", archivedAt: "2030-01-01" }],
        NOW,
      ),
    ).toThrow("is not an archive address");
    expect(() =>
      planRetention(
        DEFAULT_RETENTION,
        [{ sha256: "0".repeat(64), environment: "test", archivedAt: "yesterday" }],
        NOW,
      ),
    ).toThrow("is not a date");
    // A time without an offset would be read in the time zone of the machine.
    expect(() =>
      planRetention(
        DEFAULT_RETENTION,
        [{ sha256: "0".repeat(64), environment: "test", archivedAt: "2030-01-01T00:00:00" }],
        NOW,
      ),
    ).toThrow("is not a date, or a date and time with an offset");
  });
});

describe("the retention job", () => {
  it("removes nothing in a dry run, then removes what the plan says from the archive", async () => {
    const root = await mkdtemp(join(tmpdir(), "libredi-retention-"));
    try {
      const archive = await FilesystemArchive.open(root);
      const old = await archive.put(encoder.encode("UNH+1+ORDERS:D:96A:UN'"));
      const kept = await archive.put(encoder.encode("UNH+2+INVOIC:D:96A:UN'"));
      const records: ArchivedRecord[] = [
        { sha256: old.sha256, environment: "test", archivedAt: "2039-01-01T00:00:00Z" },
        { sha256: kept.sha256, environment: "test", archivedAt: "2039-12-31T00:00:00Z" },
      ];
      const plan = planRetention(DEFAULT_RETENTION, records, NOW);
      const report = formatRetentionPlan(plan);
      expect(report).toContain("test: 2 records, 1 past their retention, 0 on legal hold");
      expect(report).toContain(
        `Files to remove: 1. Files kept: 1.\n  ${old.sha256}  expired 2039-04-01T00:00:00.000Z`,
      );

      expect(await applyRetention(plan, archive)).toEqual({
        dryRun: true,
        removed: 0,
        missing: 0,
        failed: [],
      });
      expect(await archive.has(old.sha256)).toBe(true);

      expect(await applyRetention(plan, archive, { dryRun: false })).toEqual({
        dryRun: false,
        removed: 1,
        missing: 0,
        failed: [],
      });
      expect(await archive.has(old.sha256)).toBe(false);
      expect(await archive.get(kept.sha256)).toEqual(encoder.encode("UNH+2+INVOIC:D:96A:UN'"));
      // Run twice: what is already gone is counted, not an error.
      expect(await applyRetention(plan, archive, { dryRun: false })).toMatchObject({
        removed: 0,
        missing: 1,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("removes a few files at a time, and finishes what a stopped run began", async () => {
    const archive = new MemoryArchive();
    const files = [];
    for (let i = 0; i < 100; i++) files.push(await archive.put(encoder.encode(`file ${i}`)));
    const plan = planRetention(
      DEFAULT_RETENTION,
      files.map(({ sha256 }) => ({
        sha256,
        environment: "test",
        archivedAt: "2030-01-01T00:00:00Z",
      })),
      NOW,
    );
    let atOnce = 0;
    let most = 0;
    let left = 40;
    const stopping = Object.assign(Object.create(archive) as MemoryArchive, {
      remove: async (sha256: string) => {
        most = Math.max(most, ++atOnce);
        await new Promise((resolve) => setImmediate(resolve));
        atOnce--;
        if (left-- <= 0) throw new Error("the store went away");
        return archive.remove(sha256);
      },
    });
    const stopped = await applyRetention(plan, stopping, { dryRun: false });
    expect(stopped).toMatchObject({ removed: 40, missing: 0 });
    expect(stopped.failed).toHaveLength(60);
    expect(most).toBe(8);
    expect(await applyRetention(plan, archive, { dryRun: false })).toEqual({
      dryRun: false,
      removed: 60,
      missing: 40,
      failed: [],
    });
  });

  it("goes on when one file cannot be removed, and says which", async () => {
    const archive = new MemoryArchive();
    const a = await archive.put(encoder.encode("a"));
    const b = await archive.put(encoder.encode("b"));
    const plan = planRetention(
      DEFAULT_RETENTION,
      [a, b].map((file) => ({
        sha256: file.sha256,
        environment: "test",
        archivedAt: "2030-01-01T00:00:00Z",
      })),
      NOW,
    );
    const failing = Object.assign(Object.create(archive) as MemoryArchive, {
      remove: async (sha256: string) => {
        if (sha256 === a.sha256) throw new Error("permission denied");
        return archive.remove(sha256);
      },
    });
    const result = await applyRetention(plan, failing, { dryRun: false });
    expect(result.removed).toBe(1);
    expect(result.failed).toEqual([{ sha256: a.sha256, error: "permission denied" }]);
  });
});
