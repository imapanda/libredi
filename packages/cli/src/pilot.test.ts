import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type DaySummary, dayOf, pilotCommand } from "./pilot.ts";

/*
 * `libredi pilot day` (#161): the daily comparison of the shadow pilot, on fictitious files made
 * from the order of the reference flow orders-to-csv.
 */

const FLOW = fileURLToPath(
  new URL("../../../examples/flows/orders-to-csv/flow.yaml", import.meta.url),
);
const ORDER = fileURLToPath(
  new URL("../../../examples/flows/orders-to-csv/fixtures/po-0100.orders.csv", import.meta.url),
);

let root: string;
const out: string[] = [];
const err: string[] = [];
const context = () => ({
  env: {},
  cwd: root,
  stdout: (text: string) => {
    out.push(text);
  },
  stderr: (text: string) => {
    err.push(text);
  },
});

/** An order of the reference flow, numbered `number`, with `quantity` on its first line. */
async function order(number: string, quantity = "12"): Promise<string> {
  return (await readFile(ORDER, "utf8"))
    .replace("PO-0100", number)
    .replace(";12;PCE;", `;${quantity};PCE;`);
}

/** Writes a file last modified at `at`. */
async function put(path: string, content: string, at: string) {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, content);
  await utimes(path, new Date(at), new Date(at));
}

const PILOT = `reports: reports
timeZone: Europe/Paris
flows:
  - name: orders
    flow: ${JSON.stringify(FLOW)}
    ours: libredi/orders
    theirs: provider/orders
    pairBy: header.ORDER_NO
    ignore:
      - { column: header.DELIVERY_DATE, reason: the provider writes the date it was asked for }
`;

const summaryOf = async (day: string) =>
  JSON.parse(await readFile(join(root, "reports", day, "summary.json"), "utf8")) as DaySummary;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "libredi-pilot-"));
  out.length = 0;
  err.length = 0;
  await writeFile(join(root, "pilot.yaml"), PILOT);
});
afterEach(() => rm(root, { recursive: true, force: true }));

describe("libredi pilot day", () => {
  it("compares the files of the day of each side, paired by their reference, and sums the day up", async () => {
    // Wednesday 15 October 2030, in Paris: 23:30 UTC on the 14th is already the 15th there.
    await put(
      join(root, "libredi/orders/orders-a.csv"),
      await order("PO-1"),
      "2030-10-14T23:30:00Z",
    );
    await put(join(root, "provider/orders/0001.csv"), await order("PO-1"), "2030-10-15T08:00:00Z");
    await put(
      join(root, "libredi/orders/orders-b.csv"),
      await order("PO-2"),
      "2030-10-15T09:00:00Z",
    );
    await put(
      join(root, "provider/orders/0002.csv"),
      await order("PO-2", "13"),
      "2030-10-15T09:00:00Z",
    );
    await put(
      join(root, "libredi/orders/orders-c.csv"),
      await order("PO-3"),
      "2030-10-15T10:00:00Z",
    );
    // The day before, in Paris: not part of the day.
    await put(
      join(root, "libredi/orders/orders-old.csv"),
      await order("PO-0"),
      "2030-10-14T21:00:00Z",
    );

    const status = await pilotCommand(["day", "pilot.yaml", "--date", "2030-10-15"], context());
    expect(err.join("")).toBe("");
    expect(status).toBe(1);
    const summary = await summaryOf("2030-10-15");
    expect(summary).toMatchObject({
      date: "2030-10-15",
      result: "different",
      cleanWorkingDays: 0,
      flows: [
        {
          name: "orders",
          result: "different",
          files: { ours: 3, theirs: 2 },
          summary: { identical: 1, different: 1, onlyOurs: 1, onlyTheirs: 0, unreadable: 0 },
          rules: { ignore: [{ value: "header.DELIVERY_DATE" }] },
        },
      ],
    });
    // The report of the flow is libredi compare's, and the files are kept as they were compared.
    const report = JSON.parse(await readFile(join(root, "reports/2030-10-15/orders.json"), "utf8"));
    expect(
      report.files.map((f: { reference: string; result: string }) => [f.reference, f.result]),
    ).toEqual([
      ["PO-1", "identical"],
      ["PO-2", "different"],
      ["PO-3", "onlyOurs"],
    ]);
    expect(
      await readFile(join(root, "reports/2030-10-15/orders/theirs/0002.csv"), "utf8"),
    ).toContain(";13;PCE;");
    const text = await readFile(join(root, "reports/2030-10-15/summary.md"), "utf8");
    expect(text).toContain("Result: **different**");
    expect(text).toContain("| orders | different | 3, 2 | 1 | 1 | 1 | 0 | 0 |");
    expect(text).toContain(
      "- orders: ignore header.DELIVERY_DATE, because the provider writes the date it was asked for",
    );
    // No value of a file in the summary: counts and rules only.
    expect(text).not.toContain("SAMPLE");
    expect(out.join("")).toBe(text);
  });

  it("counts the working days in a row without a difference, over a weekend", async () => {
    const clean = async (day: string) => {
      await put(
        join(root, `libredi/orders/${day}/a.csv`),
        await order(`PO-${day}`),
        `${day}T10:00:00Z`,
      );
      await put(
        join(root, `provider/orders/${day}/b.csv`),
        await order(`PO-${day}`),
        `${day}T10:00:00Z`,
      );
      return pilotCommand(["day", "pilot.yaml", "--date", day], context());
    };
    // Thursday, Friday, then Monday: the weekend is not a working day.
    expect(await clean("2030-10-17")).toBe(0);
    expect(await clean("2030-10-18")).toBe(0);
    expect(await clean("2030-10-21")).toBe(0);
    expect((await summaryOf("2030-10-21")).cleanWorkingDays).toBe(3);
    // Tuesday is different: the count starts again.
    await put(
      join(root, "libredi/orders/2030-10-22/a.csv"),
      await order("PO-9"),
      "2030-10-22T10:00:00Z",
    );
    await put(
      join(root, "provider/orders/2030-10-22/b.csv"),
      await order("PO-9", "1"),
      "2030-10-22T10:00:00Z",
    );
    expect(await pilotCommand(["day", "pilot.yaml", "--date", "2030-10-22"], context())).toBe(1);
    expect((await summaryOf("2030-10-22")).cleanWorkingDays).toBe(0);
    // Fixed and compared again: the day is clean, and so are the three before it.
    await put(
      join(root, "provider/orders/2030-10-22/b.csv"),
      await order("PO-9"),
      "2030-10-22T10:00:00Z",
    );
    expect(await pilotCommand(["day", "pilot.yaml", "--date", "2030-10-22"], context())).toBe(0);
    expect((await summaryOf("2030-10-22")).cleanWorkingDays).toBe(4);
    // A working day that was not compared ends the run.
    await rm(join(root, "reports/2030-10-18"), { recursive: true });
    expect(await clean("2030-10-23")).toBe(0);
    expect((await summaryOf("2030-10-23")).cleanWorkingDays).toBe(3);
  });

  it("compares yesterday, in the time zone of the pilot, by default", async () => {
    await mkdir(join(root, "libredi/orders"), { recursive: true });
    await mkdir(join(root, "provider/orders"), { recursive: true });
    const status = await pilotCommand(
      ["day", "pilot.yaml"],
      context(),
      () => new Date("2030-10-16T05:30:00Z"),
    );
    expect(status).toBe(0);
    expect((await summaryOf("2030-10-15")).result).toBe("identical");
    expect(dayOf(new Date("2030-10-15T22:30:00Z"), "Europe/Paris")).toBe("2030-10-16");
  });

  it("says when a flow could not be compared, and compares the others", async () => {
    await writeFile(
      join(root, "pilot.yaml"),
      `${PILOT}  - name: missing
    flow: ${JSON.stringify(FLOW)}
    ours: libredi/nowhere
    theirs: provider/nowhere
`,
    );
    await mkdir(join(root, "libredi/orders"), { recursive: true });
    await mkdir(join(root, "provider/orders"), { recursive: true });
    expect(await pilotCommand(["day", "pilot.yaml", "--date", "2030-10-15"], context())).toBe(3);
    const summary = await summaryOf("2030-10-15");
    expect(summary.result).toBe("failed");
    expect(summary.flows.map((flow) => flow.result)).toEqual(["identical", "failed"]);
    expect(summary.flows[1]?.error).toContain("cannot gather the files of the day");
    // The reason, which can name a file, stays out of the summary that cron mails.
    const text = await readFile(join(root, "reports/2030-10-15/summary.md"), "utf8");
    expect(text).toContain("Not compared: missing. Why is in summary.json");
    expect(text).not.toContain("nowhere");
  });

  it("takes the files of the day in the time zone of the pilot, on the day the clocks change", async () => {
    // Sunday 27 October 2030: Paris goes from UTC+2 to UTC+1 at 01:00 UTC.
    const at = async (name: string, instant: string) =>
      put(join(root, `libredi/orders/${name}.csv`), await order(name.toUpperCase()), instant);
    await at("po-a", "2030-10-26T22:30:00Z"); // 00:30 on the 27th, summer time
    await at("po-b", "2030-10-27T22:30:00Z"); // 23:30 on the 27th, winter time
    await at("po-c", "2030-10-27T23:30:00Z"); // 00:30 on the 28th
    await at("po-d", "2030-10-26T21:30:00Z"); // 23:30 on the 26th
    await mkdir(join(root, "provider/orders"), { recursive: true });
    await writeFile(join(root, "libredi/orders/.hidden.csv"), await order("PO-X"));
    await mkdir(join(root, "libredi/orders/elsewhere"), { recursive: true });
    expect(await pilotCommand(["day", "pilot.yaml", "--date", "2030-10-27"], context())).toBe(1);
    expect((await summaryOf("2030-10-27")).flows[0]?.files).toEqual({ ours: 2, theirs: 0 });
  });

  it("follows a link to a file, and leaves nothing of an earlier run of the day", async () => {
    await put(join(root, "store/0001.csv"), await order("PO-1"), "2030-10-15T09:00:00Z");
    await put(
      join(root, "libredi/orders/2030-10-15/a.csv"),
      await order("PO-1"),
      "2030-10-15T09:00:00Z",
    );
    await mkdir(join(root, "provider/orders/2030-10-15"), { recursive: true });
    await symlink(join(root, "store/0001.csv"), join(root, "provider/orders/2030-10-15/0001.csv"));
    expect(await pilotCommand(["day", "pilot.yaml", "--date", "2030-10-15"], context())).toBe(0);
    expect((await summaryOf("2030-10-15")).flows[0]?.files).toEqual({ ours: 1, theirs: 1 });
    // Compared again once the flow cannot be read: no report of the first run stays.
    await writeFile(
      join(root, "pilot.yaml"),
      PILOT.replace(JSON.stringify(FLOW), '"missing.yaml"'),
    );
    expect(await pilotCommand(["day", "pilot.yaml", "--date", "2030-10-15"], context())).toBe(3);
    await expect(readFile(join(root, "reports/2030-10-15/orders.json"))).rejects.toThrow();
  });

  it("neither counts nor ends the clean days with a day that has no file", async () => {
    const day = async (date: string, files: boolean) => {
      await mkdir(join(root, `libredi/orders/${date}`), { recursive: true });
      await mkdir(join(root, `provider/orders/${date}`), { recursive: true });
      if (files) {
        await writeFile(join(root, `libredi/orders/${date}/a.csv`), await order(`PO-${date}`));
        await writeFile(join(root, `provider/orders/${date}/b.csv`), await order(`PO-${date}`));
      }
      return pilotCommand(["day", "pilot.yaml", "--date", date], context());
    };
    expect(await day("2030-10-14", true)).toBe(0);
    expect(await day("2030-10-15", false)).toBe(0);
    expect(await summaryOf("2030-10-15")).toMatchObject({ files: 0, cleanWorkingDays: 1 });
    expect(await readFile(join(root, "reports/2030-10-15/summary.md"), "utf8")).toContain(
      "No file on either side",
    );
    expect(await day("2030-10-16", true)).toBe(0);
    expect((await summaryOf("2030-10-16")).cleanWorkingDays).toBe(2);
  });

  it("refuses a pilot file it cannot use, and a rule without its reason", async () => {
    await writeFile(
      join(root, "pilot.yaml"),
      PILOT.replace(", reason: the provider writes the date it was asked for", ""),
    );
    expect(await pilotCommand(["day", "pilot.yaml"], context())).toBe(3);
    expect(err.join("")).toContain("flows[0].ignore[0].reason");
    err.length = 0;
    await writeFile(join(root, "pilot.yaml"), PILOT.replace("Europe/Paris", "Mars/Olympus"));
    expect(await pilotCommand(["day", "pilot.yaml"], context())).toBe(3);
    expect(err.join("")).toContain("timeZone Mars/Olympus");
    expect(await pilotCommand(["day"], context())).toBe(2);
    expect(await pilotCommand(["day", "pilot.yaml", "--date", "15/10/2030"], context())).toBe(2);
    expect(await pilotCommand(["day", "pilot.yaml", "--date", "2030-02-31"], context())).toBe(2);
    await writeFile(
      join(root, "pilot.yaml"),
      PILOT.replace("ours: libredi/orders", "ours: reports/in"),
    );
    expect(await pilotCommand(["day", "pilot.yaml"], context())).toBe(3);
    expect(err.join("")).toContain("flows[0].ours is inside the reports folder");
    expect(await pilotCommand(["night"], context())).toBe(2);
  });
});

describe("libredi pilot day, from the review of 2027-01-01", () => {
  const day = ["day", "pilot.yaml", "--date", "2030-10-15"];

  it("leaves no summary of the day when a run stops half-way, so the next days do not count it", async () => {
    await put(join(root, "libredi/orders/a.csv"), await order("PO-1"), "2030-10-15T09:00:00Z");
    await put(join(root, "provider/orders/a.csv"), await order("PO-1"), "2030-10-15T09:00:00Z");
    expect(await pilotCommand(day, context())).toBe(0);
    expect((await summaryOf("2030-10-15")).result).toBe("identical");
    // A second run that cannot write its summary (here a folder stands where it would go).
    await rm(join(root, "reports/2030-10-15/summary.md"));
    await mkdir(join(root, "reports/2030-10-15/summary.md/blocked"), { recursive: true });
    expect(await pilotCommand(day, context())).toBe(4);
    await expect(summaryOf("2030-10-15")).rejects.toThrow(/ENOENT/);
  });

  it("refuses a second run of the same day while one runs, and leaves no lock after a run", async () => {
    await put(join(root, "libredi/orders/a.csv"), await order("PO-1"), "2030-10-15T09:00:00Z");
    await put(join(root, "provider/orders/a.csv"), await order("PO-1"), "2030-10-15T09:00:00Z");
    await mkdir(join(root, "reports/.run-2030-10-15"), { recursive: true });
    expect(await pilotCommand(day, context())).toBe(4);
    expect(err.join("")).toContain("another run compares this day");
    await rm(join(root, "reports/.run-2030-10-15"), { recursive: true });
    expect(await pilotCommand(day, context())).toBe(0);
    expect(
      (await readdir(join(root, "reports"))).filter((name) => name.startsWith(".run-")),
    ).toEqual([]);
  });

  it("says what it did not compare in the folder of a day: a subfolder, a hidden file", async () => {
    await put(join(root, "libredi/orders/a.csv"), await order("PO-1"), "2030-10-15T09:00:00Z");
    await put(
      join(root, "provider/orders/2030-10-15/a.csv"),
      await order("PO-1"),
      "2030-10-15T09:00:00Z",
    );
    await put(
      join(root, "provider/orders/2030-10-15/.b.csv"),
      await order("PO-2"),
      "2030-10-15T09:00:00Z",
    );
    await put(
      join(root, "provider/orders/2030-10-15/late/c.csv"),
      await order("PO-3"),
      "2030-10-15T09:00:00Z",
    );
    expect(await pilotCommand(day, context())).toBe(0);
    const [flow] = (await summaryOf("2030-10-15")).flows;
    expect(flow?.skipped).toEqual({ ours: 0, theirs: 2 });
    expect(await readFile(join(root, "reports/2030-10-15/summary.md"), "utf8")).toContain(
      "Not compared, in the files of the day: orders (0 ours, 2 theirs)",
    );
  });

  it("refuses a flow named summary, the same folder on both sides, and a name that is not a text", async () => {
    for (const [pilot, message] of [
      [PILOT.replace("name: orders", "name: summary"), "is the name of the summary of each day"],
      [PILOT.replace("theirs: provider/orders", "theirs: libredi/orders"), "are the same folder"],
      [PILOT.replace("name: orders", "name: 12"), "is a text that is not empty"],
    ] as const) {
      err.length = 0;
      await writeFile(join(root, "pilot.yaml"), pilot);
      expect(await pilotCommand(day, context()), message).toBe(3);
      expect(err.join(""), message).toContain(message);
    }
  });
});
