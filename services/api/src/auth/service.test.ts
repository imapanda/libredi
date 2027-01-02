import { describe, expect, it, vi } from "vitest";
import { InMemoryTokenRepository } from "./repository.ts";
import { roleAllows } from "./roles.ts";
import { BOOTSTRAP_TOKEN_HOURS, LastAdminToken, TokenService } from "./service.ts";

function serviceAt(start: string) {
  let now = new Date(start);
  const service = new TokenService(new InMemoryTokenRepository(), () => now);
  return { service, advance: (ms: number) => (now = new Date(now.getTime() + ms)) };
}

const DAY = 24 * 60 * 60 * 1000;

describe("TokenService", () => {
  it("accepts a created token and returns its record without the secret", async () => {
    const { service } = serviceAt("2026-01-01T00:00:00Z");
    const { token, secret } = await service.create({ name: "ci", role: "operator" });
    expect(secret.startsWith(`libredi_${token.id}_`)).toBe(true);
    expect(JSON.stringify(token)).not.toContain(secret.slice(-43));
    await expect(service.verify(secret)).resolves.toEqual({ ok: true, token });
  });

  it("refuses a malformed token, an unknown id and a wrong secret", async () => {
    const { service } = serviceAt("2026-01-01T00:00:00Z");
    const { token, secret } = await service.create({ name: "ci", role: "viewer" });
    expect(await service.verify("nope")).toMatchObject({ ok: false, reason: "malformed" });
    const unknown = `libredi_ffffffffffffffff_${secret.slice(-43)}`;
    expect(await service.verify(unknown)).toMatchObject({ ok: false, reason: "unknown" });
    const wrong = `libredi_${token.id}_${"A".repeat(43)}`;
    expect(await service.verify(wrong)).toMatchObject({ ok: false, reason: "wrong secret" });
  });

  it("refuses a token once revoked", async () => {
    const { service } = serviceAt("2026-01-01T00:00:00Z");
    const { token, secret } = await service.create({ name: "ci", role: "viewer" });
    await service.revoke(token.id);
    expect(await service.verify(secret)).toMatchObject({ ok: false, reason: "revoked" });
  });

  it("refuses a token from the moment it expires", async () => {
    const { service, advance } = serviceAt("2026-01-01T00:00:00Z");
    const { token, secret } = await service.create({
      name: "ci",
      role: "viewer",
      expiresInDays: 2,
    });
    expect(token.expiresAt?.toISOString()).toBe("2026-01-03T00:00:00.000Z");
    advance(2 * DAY - 1);
    expect((await service.verify(secret)).ok).toBe(true);
    advance(1);
    expect(await service.verify(secret)).toMatchObject({ ok: false, reason: "expired" });
  });

  it("gives a created token a 90-day lifetime unless asked otherwise", async () => {
    const { service } = serviceAt("2026-01-01T00:00:00Z");
    const { token } = await service.create({ name: "ci", role: "viewer" });
    expect(token.expiresAt?.toISOString()).toBe("2026-04-01T00:00:00.000Z");
    const long = await service.create({ name: "erp", role: "operator", expiresInDays: 365 });
    expect(long.token.expiresAt?.toISOString()).toBe("2027-01-01T00:00:00.000Z");
  });

  it("refuses to revoke the last active admin token", async () => {
    const { service, advance } = serviceAt("2026-01-01T00:00:00Z");
    const first = await service.create({ name: "first admin", role: "admin" });
    await expect(service.revoke(first.token.id)).rejects.toBeInstanceOf(LastAdminToken);
    const second = await service.create({ name: "second admin", role: "admin", expiresInDays: 1 });
    const revoked = await service.revoke(first.token.id);
    expect(revoked).toMatchObject({ changed: true, token: { revokedAt: expect.any(Date) } });
    // Again: nothing is changed.
    expect(await service.revoke(first.token.id)).toEqual({ ...revoked, changed: false });
    // An expired admin does not count: the last active one is still protected.
    const third = await service.create({ name: "third admin", role: "admin" });
    advance(DAY);
    expect((await service.verify(second.secret)).ok).toBe(false);
    await expect(service.revoke(third.token.id)).rejects.toBeInstanceOf(LastAdminToken);
  });

  describe("the bootstrap token of .env", () => {
    const value = `libredi_0123456789abcdef_${"b".repeat(43)}`;

    it("is registered once as a short-lived admin token, and a malformed one is refused", async () => {
      const { service } = serviceAt("2026-01-01T00:00:00Z");
      expect(await service.registerBootstrap(value)).toBe("registered");
      expect(await service.registerBootstrap(value)).toBe("known");
      const verified = await service.verify(value);
      expect(verified).toMatchObject({ ok: true, token: { role: "admin", bootstrap: true } });
      expect(verified.ok && verified.token.expiresAt?.toISOString()).toBe(
        "2026-01-02T00:00:00.000Z",
      );
      await expect(service.registerBootstrap("libredi_short")).rejects.toThrow(/format/);
    });

    it("is known when another replica registers it in between, and an insert that fails says why", async () => {
      const repository = new InMemoryTokenRepository();
      const insert = repository.insert.bind(repository);
      // The other replica's insert comes between this one's look and its own.
      const late = vi.spyOn(repository, "insert").mockImplementationOnce(async (token) => {
        await insert(token);
        throw new Error("duplicate key value violates unique constraint");
      });
      const service = new TokenService(repository);
      expect(await service.registerBootstrap(value)).toBe("known");
      expect((await service.verify(value)).ok).toBe(true);
      late.mockRejectedValueOnce(new Error("the database is read-only"));
      const other = `libredi_0123456789abcde0_${"b".repeat(43)}`;
      await expect(service.registerBootstrap(other)).rejects.toThrow("the database is read-only");
    });

    it(`expires ${BOOTSTRAP_TOKEN_HOURS} hours after it is registered`, async () => {
      const { service, advance } = serviceAt("2026-01-01T00:00:00Z");
      await service.registerBootstrap(value);
      advance(BOOTSTRAP_TOKEN_HOURS * 60 * 60 * 1000);
      expect(await service.verify(value)).toMatchObject({ ok: false, reason: "expired" });
    });

    it("is revoked as soon as an admin token is created with it, and stays revoked", async () => {
      const { service } = serviceAt("2026-01-01T00:00:00Z");
      await service.registerBootstrap(value);
      const bootstrap = await service.verify(value);
      if (!bootstrap.ok) throw new Error("the bootstrap token must work at first");
      await service.create({ name: "viewer", role: "viewer" }, bootstrap.token);
      expect((await service.verify(value)).ok).toBe(true);
      // An admin of test alone would leave production without an administrator: it stays.
      await service.create({ name: "test admin", role: "admin" }, bootstrap.token);
      expect((await service.verify(value)).ok).toBe(true);
      await service.create(
        { name: "admin", role: "admin", environments: ["test", "production"] },
        bootstrap.token,
      );
      expect(await service.verify(value)).toMatchObject({ ok: false, reason: "revoked" });
      expect(await service.registerBootstrap(value)).toBe("known");
      expect((await service.verify(value)).ok).toBe(false);
    });
  });

  it("knows whether an active admin token exists", async () => {
    const { service, advance } = serviceAt("2026-01-01T00:00:00Z");
    expect(await service.hasActiveAdmin()).toBe(false);
    await service.create({ name: "viewer", role: "viewer" });
    expect(await service.hasActiveAdmin()).toBe(false);
    await service.create({ name: "admin", role: "admin", expiresInDays: 1 });
    expect(await service.hasActiveAdmin()).toBe(true);
    advance(DAY);
    expect(await service.hasActiveAdmin()).toBe(false);
  });
});

describe("roles", () => {
  it.each([
    ["viewer", "viewer", true],
    ["viewer", "operator", false],
    ["viewer", "admin", false],
    ["operator", "viewer", true],
    ["operator", "operator", true],
    ["operator", "admin", false],
    ["admin", "viewer", true],
    ["admin", "operator", true],
    ["admin", "admin", true],
  ] as const)("%s may do what needs %s: %s", (granted, required, allowed) => {
    expect(roleAllows(granted, required)).toBe(allowed);
  });

  describe("environments (#274)", () => {
    it("are test only unless asked, and the bootstrap token has both", async () => {
      const { service } = serviceAt("2026-01-01T00:00:00Z");
      const plain = await service.create({ name: "ops", role: "operator" });
      expect(plain.token.environments).toEqual(["test"]);
      const both = await service.create({
        name: "prod",
        role: "operator",
        environments: ["production", "test", "production"],
      });
      expect(both.token.environments).toEqual(["test", "production"]);
      const value = `libredi_0123456789abcdef_${"b".repeat(43)}`;
      await service.registerBootstrap(value);
      const bootstrap = await service.verify(value);
      expect(bootstrap).toMatchObject({
        ok: true,
        token: { environments: ["test", "production"] },
      });
    });

    it("cannot be given by a token that does not have them", async () => {
      const { service } = serviceAt("2026-01-01T00:00:00Z");
      const testAdmin = await service.create({ name: "test admin", role: "admin" });
      await expect(
        service.create(
          { name: "prod", role: "viewer", environments: ["production"] },
          testAdmin.token,
        ),
      ).rejects.toMatchObject({ statusCode: 403, message: /production/ });
      const viewer = await service.create({ name: "v", role: "viewer" }, testAdmin.token);
      expect(viewer.token.environments).toEqual(["test"]);
    });

    it("keep an admin on each environment: the last admin of production cannot be revoked", async () => {
      const { service } = serviceAt("2026-01-01T00:00:00Z");
      const everywhere = await service.create({
        name: "root",
        role: "admin",
        environments: ["test", "production"],
      });
      await service.create({ name: "test admin", role: "admin" });
      await expect(service.revoke(everywhere.token.id)).rejects.toMatchObject({
        statusCode: 409,
        message: /last active admin token of production/,
      });
    });

    it("refuses one of two simultaneous revocations of the last two admins of production", async () => {
      const { service } = serviceAt("2026-01-01T00:00:00Z");
      const admin = (name: string) =>
        service.create({ name, role: "admin", environments: ["test", "production"] });
      const a = await admin("a");
      const b = await admin("b");
      await service.create({ name: "test admin", role: "admin" });
      const outcomes = await Promise.allSettled([
        service.revoke(a.token.id),
        service.revoke(b.token.id),
      ]);
      expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["fulfilled", "rejected"]);
      const left = (await service.list()).filter((token) => token.revokedAt === null);
      expect(left.some((token) => token.environments.includes("production"))).toBe(true);
    });

    it("hides from an admin of test the production tokens it would revoke", async () => {
      const { service } = serviceAt("2026-01-01T00:00:00Z");
      const prod = await service.create({
        name: "prod viewer",
        role: "viewer",
        environments: ["production"],
      });
      const testAdmin = await service.create({ name: "test admin", role: "admin" });
      expect(await service.revoke(prod.token.id, testAdmin.token)).toBeUndefined();
      expect((await service.list()).find((t) => t.id === prod.token.id)?.revokedAt).toBeNull();
    });
  });

  it("refuses one of two simultaneous revocations of the last two admin tokens", async () => {
    const service = new TokenService(new InMemoryTokenRepository());
    const a = await service.create({ name: "a", role: "admin" });
    const b = await service.create({ name: "b", role: "admin" });
    const outcomes = await Promise.allSettled([
      service.revoke(a.token.id),
      service.revoke(b.token.id),
    ]);
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await service.hasActiveAdmin()).toBe(true);
  });
});
