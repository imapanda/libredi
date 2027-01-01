import { describe, expect, it } from "vitest";
import { InMemoryTokenRepository, type StoredToken, type TokenRepository } from "./repository.ts";

/** Behaviour every TokenRepository must have; the PostgreSQL one will run it too. */
export function describeTokenRepository(name: string, create: () => Promise<TokenRepository>) {
  const token = (id: string, createdAt: string): StoredToken => ({
    id,
    name: `token ${id}`,
    role: "viewer",
    environments: ["test"],
    secretHash: "0".repeat(64),
    createdAt: new Date(createdAt),
    expiresAt: null,
    revokedAt: null,
    assistant: false,
    bootstrap: false,
  });

  describe(`${name} token repository`, () => {
    it("finds an inserted token by id, and nothing for an unknown id", async () => {
      const repository = await create();
      await repository.insert(token("a", "2026-01-01T00:00:00Z"));
      expect(await repository.findById("a")).toEqual(token("a", "2026-01-01T00:00:00Z"));
      expect(await repository.findById("b")).toBeUndefined();
    });

    it("refuses a second token with the same id", async () => {
      const repository = await create();
      await repository.insert(token("a", "2026-01-01T00:00:00Z"));
      await expect(repository.insert(token("a", "2026-02-01T00:00:00Z"))).rejects.toThrow();
    });

    it("lists tokens newest first", async () => {
      const repository = await create();
      await repository.insert(token("old", "2026-01-01T00:00:00Z"));
      await repository.insert(token("new", "2026-03-01T00:00:00Z"));
      await repository.insert(token("mid", "2026-02-01T00:00:00Z"));
      expect((await repository.list()).map((t) => t.id)).toEqual(["new", "mid", "old"]);
    });

    it("revokes once: a second revocation keeps the first date", async () => {
      const repository = await create();
      await repository.insert(token("a", "2026-01-01T00:00:00Z"));
      const first = new Date("2026-04-01T00:00:00Z");
      expect((await repository.revoke("a", first))?.revokedAt).toEqual(first);
      expect((await repository.revoke("a", new Date("2026-05-01T00:00:00Z")))?.revokedAt).toEqual(
        first,
      );
      expect((await repository.findById("a"))?.revokedAt).toEqual(first);
      expect(await repository.revoke("missing", first)).toBeUndefined();
    });

    it("never dates a revocation before the token's creation", async () => {
      const repository = await create();
      const created = new Date("2026-01-01T00:00:00Z");
      await repository.insert(token("young", "2026-01-01T00:00:00Z"));
      // The api dates a revocation 5 minutes back: a token made a minute ago is revoked from its
      // creation, not refused by the database.
      const before = new Date(created.getTime() - 5 * 60 * 1000);
      expect((await repository.revoke("young", before))?.revokedAt).toEqual(created);
      expect((await repository.findById("young"))?.revokedAt).toEqual(created);
    });

    it("retires at a time to come, and an earlier revocation wins (#149)", async () => {
      const repository = await create();
      await repository.insert(token("r", "2026-01-01T00:00:00Z"));
      const later = new Date("2026-06-02T00:00:00Z");
      const sooner = new Date("2026-06-01T12:00:00Z");
      expect((await repository.revoke("r", later))?.revokedAt).toEqual(later);
      // A revocation before the retirement moves it sooner; one after it changes nothing.
      expect((await repository.revoke("r", sooner))?.revokedAt).toEqual(sooner);
      expect((await repository.revoke("r", later))?.revokedAt).toEqual(sooner);
      expect((await repository.findById("r"))?.revokedAt).toEqual(sooner);
    });

    it("runs the check with the token and the admins, and revokes nothing when it throws", async () => {
      const repository = await create();
      await repository.insert({ ...token("b", "2026-01-01T00:00:00Z"), role: "admin" });
      await repository.insert({ ...token("c", "2026-01-02T00:00:00Z"), role: "admin" });
      await repository.insert(token("v", "2026-01-03T00:00:00Z"));
      const seen: string[] = [];
      await expect(
        repository.revoke("b", new Date("2026-06-01T00:00:00Z"), (target, admins) => {
          seen.push(target.id, ...admins.map((admin) => admin.id).sort());
          throw new Error("refused");
        }),
      ).rejects.toThrow("refused");
      expect(seen).toEqual(["b", "b", "c"]);
      expect((await repository.findById("b"))?.revokedAt).toBeNull();
    });
  });
}

describeTokenRepository("in-memory", async () => new InMemoryTokenRepository());
