import { describe, expect, it, vi } from "vitest";
import { checkConnections } from "./room.ts";

describe("the connections an api replica may open", () => {
  const check = async (room: { usable: number; used: number; others: number }, pool: number) => {
    const warn = vi.fn();
    await checkConnections(async () => room, pool, { warn });
    return warn;
  };

  it("say nothing when they are free", async () => {
    expect(await check({ usable: 197, used: 188, others: 100 }, 10)).not.toHaveBeenCalled();
  });

  it("warn when fewer are free: they are opened as requests need them", async () => {
    const warn = await check({ usable: 197, used: 189, others: 100 }, 10);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      { pool: 10, free: 9 },
      expect.stringContaining("fewer connections free than the pool of this replica may open"),
    );
  });

  it("stop the api when PostgreSQL never has as many", async () => {
    await expect(check({ usable: 47, used: 1, others: 0 }, 50)).rejects.toThrow(
      "LIBREDI_API_DATABASE_CONNECTIONS is 50, and PostgreSQL gives 47 connections to all the services",
    );
  });

  it("are not counted when PostgreSQL does not answer", async () => {
    const warn = vi.fn();
    await checkConnections(async () => Promise.reject(new Error("no answer")), 10, { warn });
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      "cannot count PostgreSQL's connections",
    );
  });
});
