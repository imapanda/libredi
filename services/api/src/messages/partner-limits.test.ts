import { defaultRegistry, Registry } from "@libredi/service-kit";
import { describe, expect, it } from "vitest";
import { buildApp } from "../app.ts";
import { MemoryAuditLog } from "../audit/log.ts";
import { InMemoryTokenRepository } from "../auth/repository.ts";
import { TokenService } from "../auth/service.ts";
import { IntakeService } from "./intake.ts";
import {
  checkPartnerLimits,
  DEFAULT_PARTNER_LIMITS,
  endpointMaxFileBytes,
  PARTNER_LIMIT_CODES,
  type PartnerLimitReached,
  type PartnerLimits,
  partnerLimitsFromEnv,
  refusalCounter,
} from "./partner-limits.ts";
import { MemoryIntakeArchive, sha256Of } from "./ports.ts";

const file = (n: number) => new TextEncoder().encode(`UNA:+.? 'UNB+UNOC:3+P${n}'`);

describe("partner limits from the environment", () => {
  it("keeps the defaults, and takes each variable that is set", () => {
    expect(partnerLimitsFromEnv({})).toEqual(DEFAULT_PARTNER_LIMITS);
    expect(
      partnerLimitsFromEnv({
        LIBREDI_PARTNER_MAX_FILE_BYTES: "1000",
        LIBREDI_PARTNER_FILES_PER_MINUTE: "",
        LIBREDI_PARTNER_FILES_PER_DAY: "500",
        LIBREDI_PARTNER_BYTES_PER_DAY: "21474836480",
      }),
    ).toEqual({
      ...DEFAULT_PARTNER_LIMITS,
      maxFileBytes: 1000,
      filesPerDay: 500,
      bytesPerDay: 20 * 1024 * 1024 * 1024,
    });
  });

  it.each(["0", "-5", "ten", "1.5"])("refuses %j", (value) => {
    expect(() => partnerLimitsFromEnv({ LIBREDI_PARTNER_FILES_PER_DAY: value })).toThrow(
      /LIBREDI_PARTNER_FILES_PER_DAY must be a whole number greater than zero/,
    );
  });

  it("takes the size an endpoint sets in its settings, and nothing else", () => {
    expect(endpointMaxFileBytes({ maxFileBytes: 2048 })).toBe(2048);
    for (const value of [0, -1, 1.5, "2048", null]) {
      expect(endpointMaxFileBytes({ maxFileBytes: value })).toBeUndefined();
    }
    expect(endpointMaxFileBytes({})).toBeUndefined();
  });
});

describe("checkPartnerLimits", () => {
  const limits: PartnerLimits = {
    maxFileBytes: 100,
    filesPerMinute: 3,
    filesPerDay: 10,
    bytesPerDay: 1000,
  };
  const now = new Date("2026-12-12T22:00:00Z");
  const check = (
    size: number,
    usage: { minute?: number; dayFiles?: number; dayBytes?: number },
    endpointMaxFileBytes?: number,
  ) =>
    checkPartnerLimits({
      limits,
      partnerId: "p1",
      endpointId: "7",
      endpointMaxFileBytes,
      size,
      now,
      usage: async (day, recent) => {
        expect(day).toEqual(new Date("2026-12-12T00:00:00Z"));
        expect(recent).toEqual(new Date(now.getTime() - 60_000));
        return {
          files: usage.dayFiles ?? 0,
          bytes: usage.dayBytes ?? 0,
          recentFiles: usage.minute ?? 0,
        };
      },
    });
  const refusal = (promise: Promise<void>) =>
    promise.then(
      () => undefined,
      (error: unknown) => error as PartnerLimitReached,
    );

  it("lets a file through under every limit, up to each limit itself", async () => {
    await expect(check(100, { minute: 2, dayFiles: 9, dayBytes: 900 })).resolves.toBeUndefined();
    // The last file of the minute, of the day, and the one that fills the bytes exactly.
    await expect(check(10, { minute: 2 })).resolves.toBeUndefined();
    await expect(check(10, { dayFiles: 9 })).resolves.toBeUndefined();
    await expect(check(100, { dayBytes: 900 })).resolves.toBeUndefined();
  });

  it("refuses a file too large for the partner, or for its endpoint, with 413 and no retry", async () => {
    expect(await refusal(check(101, {}))).toMatchObject({
      code: "FILE_TOO_LARGE",
      statusCode: 413,
      retryAfterSeconds: undefined,
    });
    // An endpoint may take less, or more, than the partner's default.
    expect(await refusal(check(60, {}, 50))).toMatchObject({ code: "FILE_TOO_LARGE" });
    await expect(check(150, {}, 200)).resolves.toBeUndefined();
  });

  it("refuses a file over the rate with 429, to try again in a minute", async () => {
    expect(await refusal(check(10, { minute: 3 }))).toMatchObject({
      code: "PARTNER_RATE_REACHED",
      statusCode: 429,
      retryAfterSeconds: 60,
    });
  });

  it("refuses a file over a daily quota with 429, to try again after midnight (UTC)", async () => {
    // 22:00 UTC: two hours to the next day.
    expect(await refusal(check(10, { dayFiles: 10 }))).toMatchObject({
      code: "PARTNER_DAILY_FILES_REACHED",
      retryAfterSeconds: 7200,
    });
    expect(await refusal(check(100, { dayBytes: 901 }))).toMatchObject({
      code: "PARTNER_DAILY_BYTES_REACHED",
      retryAfterSeconds: 7200,
    });
  });
});

describe("the intake, for what a partner may send (#398)", () => {
  async function setup(partnerLimits: PartnerLimits) {
    const tokens = new TokenService(new InMemoryTokenRepository());
    const operator = (await tokens.create({ name: "connectors", role: "operator" })).secret;
    const archive = new MemoryIntakeArchive();
    // Endpoint 7 is partner p1's and takes 40 bytes at most; endpoint 8 is the ERP's.
    const endpoints = {
      endpoint: async (_environment: string, idOrName: string) =>
        idOrName === "7"
          ? { id: "7", partnerId: "p1", maxFileBytes: 40, enabled: true }
          : idOrName === "8"
            ? { id: "8", partnerId: null, enabled: true }
            : undefined,
    };
    const audit = new MemoryAuditLog();
    const intake = new IntakeService({ archive, endpoints, partnerLimits });
    const app = buildApp({ tokens, intake, audit });
    const headers = { authorization: `Bearer ${operator}` };
    const post = (bytes: Uint8Array, query: string, key?: string) =>
      app.inject({
        method: "POST",
        url: `/messages?environment=test${query}`,
        headers: {
          ...headers,
          "content-type": "application/octet-stream",
          ...(key === undefined ? {} : { "idempotency-key": key }),
        },
        payload: Buffer.from(bytes),
      });
    const record = async (
      bytes: Uint8Array,
      endpointId: string | undefined,
      partnerId?: string,
    ) => {
      await archive.put(bytes);
      return app.inject({
        method: "POST",
        url: "/messages/archived",
        headers,
        payload: {
          environment: "test",
          archiveSha256: sha256Of(bytes),
          size: bytes.byteLength,
          receivedAt: new Date().toISOString(),
          idempotencyKey: `connectors:${endpointId ?? "none"}:${sha256Of(bytes)}`,
          ...(endpointId === undefined ? {} : { endpointId }),
          ...(partnerId === undefined ? {} : { partnerId }),
        },
      });
    };
    const refusals = async () =>
      (await audit.list({ action: "message.refused", limit: 50 })).items.map((entry) => ({
        targetId: entry.targetId,
        outcome: entry.outcome,
        details: entry.details,
      }));
    // A reference to an object the archive does not hold: what is refused before the archive is
    // read answers its own reason, not 422.
    const unread = (size: number) =>
      app.inject({
        method: "POST",
        url: "/messages/archived",
        headers,
        payload: {
          environment: "test",
          archiveSha256: "f".repeat(64),
          size,
          receivedAt: new Date().toISOString(),
          idempotencyKey: `unread-${size}`,
          endpointId: "7",
        },
      });
    return { post, record, refusals, unread };
  }

  it("refuses a file already archived over its partner's limits before it reads the archive (#480)", async () => {
    const { unread } = await setup(DEFAULT_PARTNER_LIMITS);
    expect((await unread(41)).statusCode).toBe(413);
    // Within the limits, the archive is read, and holds no such object.
    expect((await unread(40)).statusCode).toBe(422);
  });

  it("refuses a partner's files over its rate, with Retry-After and an audit entry, and no other's", async () => {
    const { post, refusals } = await setup({ ...DEFAULT_PARTNER_LIMITS, filesPerMinute: 2 });
    expect((await post(file(1), "&partnerId=p1", "k1")).statusCode).toBe(201);
    expect((await post(file(2), "&partnerId=p1")).statusCode).toBe(201);
    const refused = await post(file(3), "&partnerId=p1");
    expect(refused.statusCode).toBe(429);
    expect(refused.headers["retry-after"]).toBe("60");
    expect(refused.headers["content-type"]).toMatch(/^application\/problem\+json/);
    expect(refused.json().detail).toMatch(/sent 2 files in the last minute/);
    expect(await refusals()).toEqual([
      {
        targetId: "p1",
        outcome: "refused",
        details: { code: "PARTNER_RATE_REACHED", endpointId: null },
      },
    ]);
    // A retry of a file already recorded is answered as before; another partner is not counted
    // against p1; a file of no partner is not taken at all (#480).
    expect((await post(file(1), "&partnerId=p1", "k1")).statusCode).toBe(200);
    expect((await post(file(4), "&partnerId=p2")).statusCode).toBe(201);
    expect((await post(file(5), "")).statusCode).toBe(400);
  });

  it("notes the first refusal of a partner for a reason in a minute, and counts every one (#398)", async () => {
    const { post, refusals } = await setup({ ...DEFAULT_PARTNER_LIMITS, filesPerMinute: 1 });
    const counted = (code: string) => {
      const series = `libredi_partner_files_refused_total{environment="test",code="${code}"} `;
      const line = defaultRegistry
        .render()
        .split("\n")
        .find((text) => text.startsWith(series));
      return Number(line?.slice(series.length));
    };
    const before = counted("PARTNER_RATE_REACHED");
    expect((await post(file(1), "&partnerId=p1")).statusCode).toBe(201);
    expect(counted("PARTNER_RATE_REACHED")).toBe(before);
    for (let n = 2; n < 6; n++) {
      expect((await post(file(n), "&partnerId=p1")).statusCode).toBe(429);
    }
    expect(await refusals()).toHaveLength(1);
    expect(counted("PARTNER_RATE_REACHED")).toBe(before + 4);
  });

  it("has every reason counted from the start, so that an alert sees the first refusal (#398)", () => {
    const registry = new Registry();
    refusalCounter(["test", "production"], registry);
    const lines = registry
      .render()
      .split("\n")
      .filter((line) => line.startsWith("libredi_partner_files_refused_total{"));
    expect(lines).toHaveLength(2 * PARTNER_LIMIT_CODES.length);
    expect(lines.every((line) => line.endsWith(" 0"))).toBe(true);
  });

  it("limits an archived file recorded for the partner its caller names, without an endpoint", async () => {
    const { record } = await setup({ ...DEFAULT_PARTNER_LIMITS, maxFileBytes: 10 });
    expect((await record(new Uint8Array(11).fill(1), undefined, "p1")).statusCode).toBe(413);
  });

  it("answers a retry of a recorded file as before, even over the partner's rate", async () => {
    const { record } = await setup({ ...DEFAULT_PARTNER_LIMITS, filesPerMinute: 1 });
    const first = new Uint8Array(5).fill(1);
    expect((await record(first, "7")).statusCode).toBe(201);
    expect((await record(new Uint8Array(5).fill(2), "7")).statusCode).toBe(429);
    expect((await record(first, "7")).statusCode).toBe(200);
  });

  it("counts duplicates as files: a partner cannot flood with the same bytes", async () => {
    const { post } = await setup({ ...DEFAULT_PARTNER_LIMITS, filesPerMinute: 2 });
    expect((await post(file(1), "&partnerId=p1")).statusCode).toBe(201);
    expect((await post(file(1), "&partnerId=p1")).json().state).toBe("duplicate");
    expect((await post(file(1), "&partnerId=p1")).statusCode).toBe(429);
  });

  it("refuses a file larger than its endpoint takes with 413, a file of the ERP is not limited", async () => {
    const { record, refusals } = await setup(DEFAULT_PARTNER_LIMITS);
    const large = new Uint8Array(41).fill(65);
    const refused = await record(large, "7");
    expect(refused.statusCode).toBe(413);
    expect(refused.headers["retry-after"]).toBeUndefined();
    expect(refused.json().detail).toBe(
      "The file has 41 bytes; a file of this endpoint may have 40 at most.",
    );
    expect(await refusals()).toEqual([
      { targetId: "p1", outcome: "refused", details: { code: "FILE_TOO_LARGE", endpointId: "7" } },
    ]);
    expect((await record(large, "8")).statusCode).toBe(201);
  });

  it("refuses a partner's file that would go over its bytes of the day", async () => {
    const { record } = await setup({ ...DEFAULT_PARTNER_LIMITS, bytesPerDay: 60 });
    expect((await record(new Uint8Array(30).fill(1), "7")).statusCode).toBe(201);
    expect((await record(new Uint8Array(30).fill(2), "7")).statusCode).toBe(201);
    const refused = await record(new Uint8Array(1).fill(3), "7");
    expect(refused.statusCode).toBe(429);
    expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
    expect(refused.json().detail).toMatch(/sent 60 bytes today/);
  });
});
