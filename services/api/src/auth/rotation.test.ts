import { describe, expect, it } from "vitest";
import { buildApp } from "../app.ts";
import { MemoryAuditLog } from "../audit/log.ts";
import { InMemoryTokenRepository } from "./repository.ts";
import { TokenService } from "./service.ts";

const HOUR = 60 * 60 * 1000;

async function setup() {
  let now = new Date("2026-12-11T22:00:00Z");
  const clock = {
    advance: (ms: number) => {
      now = new Date(now.getTime() + ms);
    },
  };
  const tokens = new TokenService(new InMemoryTokenRepository(), () => now);
  const root = (
    await tokens.create({ name: "root", role: "admin", environments: ["test", "production"] })
  ).secret;
  const testAdmin = (await tokens.create({ name: "test admin", role: "admin" })).secret;
  const erp = await tokens.create({
    name: "erp import",
    role: "operator",
    environments: ["production"],
    expiresInDays: 30,
  });
  const audit = new MemoryAuditLog({ now: () => now });
  const app = buildApp({ tokens, audit });
  const as = (token: string, method: "GET" | "POST" | "DELETE", url: string, body?: object) =>
    app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${token}` },
      ...(body === undefined ? {} : { payload: body }),
    });
  const works = async (token: string) => (await as(token, "GET", "/auth/me")).statusCode === 200;
  return { tokens, root, testAdmin, erp, audit, as, works, clock };
}

describe("rotating an API token (#149)", () => {
  it("gives a new token like the old, and keeps the old one working for the grace period", async () => {
    const { root, erp, as, works, clock, audit } = await setup();
    const rotated = await as(root, "POST", `/tokens/${erp.token.id}/rotation`, { graceHours: 2 });
    expect(rotated.statusCode).toBe(201);
    expect(rotated.headers["cache-control"]).toBe("no-store");
    const body = rotated.json();
    expect(body.token).toMatchObject({
      name: "erp import",
      role: "operator",
      environments: ["production"],
      revokedAt: null,
      retiresAt: null,
    });
    expect(body.token.id).not.toBe(erp.token.id);
    expect(body.retiring).toMatchObject({
      id: erp.token.id,
      revokedAt: null,
      retiresAt: "2026-12-12T00:00:00.000Z",
    });
    // Both work during the grace period: no gap for the program that switches.
    expect(await works(body.secret)).toBe(true);
    expect(await works(erp.secret)).toBe(true);
    const listed = (await as(root, "GET", "/tokens")).json().items;
    expect(listed.find((t: { id: string }) => t.id === erp.token.id).retiresAt).toBe(
      "2026-12-12T00:00:00.000Z",
    );

    clock.advance(2 * HOUR);
    expect(await works(erp.secret)).toBe(false);
    expect(await works(body.secret)).toBe(true);
    const after = (await as(root, "GET", "/tokens")).json().items;
    expect(after.find((t: { id: string }) => t.id === erp.token.id)).toMatchObject({
      revokedAt: "2026-12-12T00:00:00.000Z",
      retiresAt: null,
    });

    const [entry] = (await audit.list({ limit: 5 })).items.filter(
      (e) => e.action === "token.rotate",
    );
    expect(entry).toMatchObject({
      action: "token.rotate",
      targetType: "token",
      targetId: erp.token.id,
      details: {
        name: "erp import",
        role: "operator",
        environments: ["production"],
        replacedBy: body.token.id,
        retiresAt: "2026-12-12T00:00:00.000Z",
      },
    });
    expect(JSON.stringify(entry)).not.toContain(body.secret);
  });

  it("retires the old token at once with no grace, and 24 hours later by default", async () => {
    const { root, erp, as, works, tokens } = await setup();
    const now = await as(root, "POST", `/tokens/${erp.token.id}/rotation`, { graceHours: 0 });
    expect(now.statusCode).toBe(201);
    expect(await works(erp.secret)).toBe(false);
    const other = await tokens.create({ name: "other", role: "viewer", environments: ["test"] });
    const later = (await as(root, "POST", `/tokens/${other.token.id}/rotation`, {})).json();
    expect(later.retiring.retiresAt).toBe("2026-12-12T22:00:00.000Z");
    expect(later.token.expiresAt).toBe("2027-03-11T22:00:00.000Z");
  });

  it("can still revoke a retiring token at once", async () => {
    const { root, erp, as, works } = await setup();
    await as(root, "POST", `/tokens/${erp.token.id}/rotation`, { graceHours: 24 });
    expect(await works(erp.secret)).toBe(true);
    expect((await as(root, "DELETE", `/tokens/${erp.token.id}`)).statusCode).toBe(204);
    expect(await works(erp.secret)).toBe(false);
  });

  it("refuses the bootstrap token, a revoked or retiring one, and a token of another environment", async () => {
    const { root, testAdmin, erp, as, tokens } = await setup();
    const bootstrap = `libredi_${"b".repeat(16)}_${"s".repeat(43)}`;
    await tokens.registerBootstrap(bootstrap);
    const rotate = (token: string, id: string, body: object = {}) =>
      as(token, "POST", `/tokens/${id}/rotation`, body);
    expect((await rotate(root, "b".repeat(16))).statusCode).toBe(409);
    // An admin of test does not see production's tokens (#274).
    expect((await rotate(testAdmin, erp.token.id)).statusCode).toBe(404);
    expect((await rotate(root, "0".repeat(16))).statusCode).toBe(404);
    expect((await rotate(root, erp.token.id, { graceHours: 169 })).statusCode).toBe(400);
    expect((await rotate(root, erp.token.id)).statusCode).toBe(201);
    const again = await rotate(root, erp.token.id);
    expect(again.statusCode).toBe(409);
    expect(again.json().detail).toMatch(/already replaced/);
    const revoked = await tokens.create({ name: "gone", role: "viewer" });
    await tokens.revoke(revoked.token.id);
    expect((await rotate(root, revoked.token.id)).statusCode).toBe(409);
  });

  it("does not count a replaced admin token as another admin (no lockout once it retires)", async () => {
    let now = new Date("2026-12-11T22:00:00Z");
    const tokens = new TokenService(new InMemoryTokenRepository(), () => now);
    const only = await tokens.create({
      name: "root",
      role: "admin",
      environments: ["test", "production"],
    });
    const app = buildApp({ tokens });
    const as = (token: string, method: "POST" | "DELETE", url: string, body?: object) =>
      app.inject({
        method,
        url,
        headers: { authorization: `Bearer ${token}` },
        ...(body === undefined ? {} : { payload: body }),
      });
    const rotated = (await as(only.secret, "POST", `/tokens/${only.token.id}/rotation`, {})).json();
    // Revoking the successor would leave the retiring token alone, and nobody in 24 hours.
    const refused = await as(only.secret, "DELETE", `/tokens/${rotated.token.id}`);
    expect(refused.statusCode).toBe(409);
    expect(await tokens.hasActiveAdmin()).toBe(true);
    now = new Date(now.getTime() + 25 * HOUR);
    expect((await tokens.verify(rotated.secret)).ok).toBe(true);
  });

  it("lets one of two rotations at the same moment through, and revokes the other's token", async () => {
    const { root, erp, as, tokens, works } = await setup();
    const answers = await Promise.all([
      as(root, "POST", `/tokens/${erp.token.id}/rotation`, {}),
      as(root, "POST", `/tokens/${erp.token.id}/rotation`, {}),
    ]);
    expect(answers.map((answer) => answer.statusCode).sort()).toEqual([201, 409]);
    const winner = answers.find((answer) => answer.statusCode === 201)?.json();
    expect(await works(winner.secret)).toBe(true);
    const live = (await tokens.list()).filter(
      (token) => token.name === "erp import" && token.revokedAt === null,
    );
    expect(live.map((token) => token.id)).toEqual([winner.token.id]);
  });

  it("is for admins only", async () => {
    const { erp, as, tokens } = await setup();
    const operator = (
      await tokens.create({ name: "ops", role: "operator", environments: ["production"] })
    ).secret;
    expect((await as(operator, "POST", `/tokens/${erp.token.id}/rotation`, {})).statusCode).toBe(
      403,
    );
    expect((await as(erp.secret, "POST", `/tokens/${erp.token.id}/rotation`, {})).statusCode).toBe(
      403,
    );
  });
});
