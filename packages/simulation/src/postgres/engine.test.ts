import { describe, expect, it } from "vitest";
import { scriptedFaults } from "../core/faults.ts";
import { Simulation } from "../core/simulation.ts";
import {
  Database,
  DatabaseError,
  type Result,
  type Session,
  type Transaction,
  table,
} from "./engine.ts";

/*
 * What the model of PostgreSQL must do as PostgreSQL does: the cases of its documentation on READ
 * COMMITTED, row locks, savepoints and deadlocks.
 */

const accounts = table<number>("accounts");

/** Statements of a small language: `get a`, `add a 5`, `lock a`, `unique k`, `fail`. */
async function interpret(tx: Transaction, text: string): Promise<Result> {
  const [verb, key = "", by = "0"] = text.split(" ");
  const rows = (value: unknown) => ({ rows: [{ value }], rowCount: 1 });
  switch (verb) {
    case "get":
      return rows(tx.get(accounts, key));
    case "all":
      return rows(tx.all(accounts));
    case "add": {
      await tx.lock(accounts, key, "no key update");
      tx.put(accounts, key, (tx.get(accounts, key) ?? 0) + Number(by));
      return rows(tx.get(accounts, key));
    }
    case "slow":
      await new Promise((resolve) => setTimeout(resolve, 50));
      return interpret(tx, `add ${key} 1`);
    case "share":
      await tx.lock(accounts, key, "key share");
      return rows(true);
    case "skip":
      return rows(tx.tryLock(accounts, key, "update"));
    case "remove":
      await tx.lock(accounts, key, "update");
      tx.remove(accounts, key);
      return rows(undefined);
    case "unique":
      return rows(await tx.unique("names", key, by));
    default:
      throw new DatabaseError("42601", `syntax error: ${text}`);
  }
}

/** Runs a story in which several sessions speak, and gives what the database then holds. */
async function story(
  tell: (
    database: Database,
    say: (session: Session, text: string) => Promise<unknown>,
    later: (ms: number) => Promise<void>,
  ) => Promise<void>,
): Promise<Database> {
  const simulation = new Simulation({ seed: 1, faults: scriptedFaults([]) });
  const database = new Database(simulation, interpret);
  let over = false;
  let failure: unknown;
  await simulation.run({
    setUp: () => {
      database.committed(accounts).set("a", 100).set("b", 10);
      simulation.service("story", async () => {
        await tell(
          database,
          async (session, text) => (await database.execute(session, text)).rows[0]?.["value"],
          (ms) => simulation.sleep(ms),
        ).catch((error: unknown) => {
          failure = error;
        });
        over = true;
      });
    },
    settled: () => over,
    limitMs: 600_000,
  });
  if (failure !== undefined) throw failure;
  expect(over).toBe(true);
  return database;
}

const codeOf = (error: unknown) => (error as { code?: string }).code;

describe("the model of PostgreSQL", () => {
  it("shows a transaction its own writes, and others only once it commits", async () => {
    await story(async (database, say) => {
      const [one, two] = [database.connect("one"), database.connect("two")];
      await say(one, "BEGIN");
      await say(two, "BEGIN");
      expect(await say(one, "add a 5")).toBe(105);
      expect(await say(two, "get a")).toBe(100);
      await say(one, "COMMIT");
      // READ COMMITTED: the second read of one transaction sees what was committed in between.
      expect(await say(two, "get a")).toBe(105);
    });
  });

  it("makes a second writer of a row wait, then work on what the first left", async () => {
    const database = await story(async (database, say, later) => {
      const [one, two] = [database.connect("one"), database.connect("two")];
      await say(one, "BEGIN");
      await say(one, "add a 5");
      let second: unknown = "waiting";
      const waiting = say(two, "add a 1").then((value) => {
        second = value;
      });
      await later(300);
      expect(second).toBe("waiting");
      await say(one, "COMMIT");
      await waiting;
      expect(second).toBe(106);
    });
    expect(database.committed(accounts).get("a")).toBe(106);
  });

  it("undoes everything at a rollback, and when the connection fails", async () => {
    const database = await story(async (database, say) => {
      const [one, two] = [database.connect("one"), database.connect("two")];
      await say(one, "BEGIN");
      await say(one, "add a 5");
      await say(one, "remove b");
      const waiting = say(two, "add a 1");
      database.disconnect(one);
      expect(await waiting).toBe(101);
      await expect(say(one, "get a")).rejects.toThrow("closed");
      await say(two, "BEGIN");
      await say(two, "add b 1");
      await say(two, "ROLLBACK");
      expect(await say(two, "all")).toEqual([101, 10]);
    });
    expect(database.busy).toBe(false);
  });

  it("takes no lock for a statement whose connection fails while it runs", async () => {
    await story(async (database, say, later) => {
      const [one, two] = [database.connect("one"), database.connect("two")];
      await say(one, "BEGIN");
      const slow = say(one, "slow a").catch(codeOf);
      await later(5);
      database.disconnect(one);
      expect(await slow).toBe("57P01");
      expect(await say(two, "skip a")).toBe(true);
    });
  });

  it("refuses every statement after one that failed, and rolls back at COMMIT", async () => {
    await story(async (database, say) => {
      const one = database.connect("one");
      await say(one, "BEGIN");
      await say(one, "add a 5");
      await expect(say(one, "nonsense")).rejects.toThrow("syntax error");
      expect(await say(one, "get a").catch(codeOf)).toBe("25P02");
      // No error: PostgreSQL answers ROLLBACK to this COMMIT.
      await say(one, "COMMIT");
      expect(await say(one, "get a")).toBe(100);
    });
  });

  it("goes back to the latest savepoint of a name, and gives back the locks taken since", async () => {
    await story(async (database, say) => {
      const [one, two] = [database.connect("one"), database.connect("two")];
      await say(one, "BEGIN");
      await say(one, "add a 1");
      await say(one, "SAVEPOINT step");
      await say(one, "add a 10");
      await say(one, "SAVEPOINT step");
      await say(one, "add b 5");
      await expect(say(one, "nonsense")).rejects.toThrow();
      await say(one, "ROLLBACK TO SAVEPOINT step");
      expect(await say(one, "all")).toEqual([111, 10]);
      // b is free again, a is not.
      expect(await say(two, "skip b")).toBe(true);
      expect(await say(two, "skip a")).toBe(false);
      // Rolled back to, a savepoint stays: again, it is the same one.
      await say(one, "ROLLBACK TO SAVEPOINT step");
      expect(await say(one, "get a")).toBe(111);
      await say(one, "RELEASE SAVEPOINT step");
      await say(one, "ROLLBACK TO SAVEPOINT step");
      expect(await say(one, "get a")).toBe(101);
      await say(one, "COMMIT");
      expect(await say(two, "get a")).toBe(101);
    });
  });

  it("gives a key of a unique index to one of two that want it at the same moment", async () => {
    await story(async (database, say) => {
      const [one, two, three] = ["one", "two", "three"].map((name) => database.connect(name));
      if (one === undefined || two === undefined || three === undefined) return;
      await say(one, "BEGIN");
      expect(await say(one, "unique k one")).toBeUndefined();
      const second = say(two, "unique k two");
      await say(one, "ROLLBACK");
      expect(await second).toBeUndefined();
      expect(await say(three, "unique k three")).toBe("two");
    });
  });

  it("finds two transactions that wait for each other, and fails one of them", async () => {
    await story(async (database, say, later) => {
      const [one, two] = [database.connect("one"), database.connect("two")];
      await say(one, "BEGIN");
      await say(two, "BEGIN");
      await say(one, "add a 1");
      await say(two, "add b 1");
      const ends = [say(one, "add b 1"), say(two, "add a 1")].map((end) =>
        end.then(
          () => "done",
          (error) => codeOf(error),
        ),
      );
      await later(1_500);
      await say(one, "ROLLBACK").catch(() => undefined);
      await say(two, "ROLLBACK").catch(() => undefined);
      expect((await Promise.all(ends)).sort()).toEqual(["40P01", "done"]);
    });
  });

  it("lets a foreign key share a row that is updated, not one that is locked FOR UPDATE", async () => {
    await story(async (database, say) => {
      const [one, two] = [database.connect("one"), database.connect("two")];
      await say(one, "BEGIN");
      await say(one, "add a 1");
      expect(await say(two, "share a")).toBe(true);
      await say(one, "skip b");
      const waiting = say(two, "share b");
      await say(one, "COMMIT");
      expect(await waiting).toBe(true);
    });
  });

  it("gives a lock that conflicts with none held, though another waits for a stronger one", async () => {
    await story(async (database, say) => {
      const [one, two, three] = ["one", "two", "three"].map((name) => database.connect(name));
      if (one === undefined || two === undefined || three === undefined) return;
      await say(one, "BEGIN");
      await say(one, "add a 1");
      await say(two, "BEGIN");
      const waiting = say(two, "remove a");
      // A foreign key, compatible with the update: it does not queue behind the removal.
      expect(await say(three, "share a")).toBe(true);
      await say(one, "COMMIT");
      await waiting;
    });
  });

  it("stops the run for an error of its own, or of the checks, whoever catches it", async () => {
    const own = story(async (database, say) => {
      database.interpret = async () => {
        throw new TypeError("a mistake in the model");
      };
      await say(database.connect("one"), "get a").catch(() => undefined);
    });
    await expect(own).rejects.toThrow("a mistake in the model");
    const checks = story(async (database, say) => {
      database.onCommit = () => {
        throw new TypeError("a mistake in a check");
      };
      await say(database.connect("one"), "add a 1").catch(() => undefined);
    });
    await expect(checks).rejects.toThrow("a mistake in a check");
  });

  it("gives up a lock after the time a transaction set", async () => {
    await story(async (database, say) => {
      const [one, two] = [database.connect("one"), database.connect("two")];
      await say(one, "BEGIN");
      await say(one, "add a 1");
      await say(two, "BEGIN");
      await say(two, "SET LOCAL lock_timeout = '5s'");
      expect(await say(two, "add a 1").catch(codeOf)).toBe("55P03");
    });
  });
});
