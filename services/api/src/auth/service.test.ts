import { describe, expect, it } from "vitest";
import { InMemoryTokenRepository } from "./repository.ts";
import { roleAllows } from "./roles.ts";
import { TokenService } from "./service.ts";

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

  it("registers an externally generated token once, and refuses a malformed one", async () => {
    const { service } = serviceAt("2026-01-01T00:00:00Z");
    const value = `libredi_0123456789abcdef_${"b".repeat(43)}`;
    expect(await service.register(value, "bootstrap", "admin")).toBe("registered");
    expect(await service.register(value, "bootstrap", "admin")).toBe("known");
    expect(await service.verify(value)).toMatchObject({ ok: true, token: { role: "admin" } });
    expect(await service.hasActiveAdmin()).toBe(true);
    await expect(service.register("libredi_short", "x", "admin")).rejects.toThrow(/format/);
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
});
