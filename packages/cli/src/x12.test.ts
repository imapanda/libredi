import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compileMapping } from "@libredi/mapping";
import {
  buildInterchange,
  readDocument,
  readTransactionSets,
  type TransactionSetDocument,
  validate,
} from "@libredi/x12";
import { loadSchema } from "@libredi/x12/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { EXIT } from "./context.ts";
import { type MappingDocument, readMapping } from "./mapping-file.ts";
import { run } from "./run.ts";
import { cli, must } from "./testing.ts";
import { takeName } from "./x12.ts";

const at = (path: string): string => fileURLToPath(new URL(`../../../${path}`, import.meta.url));
const SCHEMA = at("contracts/x12-schema/examples/fictitious-orders.x12-schema.yaml");
const sample = (path: string): string => at(`samples/x12/${path}.x12`);
const ORDER = sample("valid/order-minimal");

let scratch: string;
beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "libredi-x12-"));
});
afterAll(() => rm(scratch, { recursive: true, force: true }));

const ACKNOWLEDGE = ["--schema", SCHEMA, "--control-number", "41", "--isa", "Q0,Q0,Q"];

describe("the command line", () => {
  it("prints its help", async () => {
    for (const args of [["--help"], ["inspect", "-h"]]) {
      const { status, out, err } = await cli(["x12", ...args]);
      expect([status, err]).toEqual([EXIT.ok, ""]);
      expect(out).toContain("Usage: libredi x12 <inspect|read|acknowledge> <file>");
    }
  });

  it.each([
    [[], "x12 needs a command"],
    [["validate", "a"], 'unknown command "x12 validate"'],
    [["inspect"], "x12 inspect needs the file"],
    [["inspect", "a", "b"], "takes one file, not 2"],
    [["inspect", "a", "--nope"], "nope"],
    [["inspect", "a", "--encoding", "latin1"], "--encoding expects utf-8 or iso-8859-1"],
    [["inspect", "a", "--max-issues", "-1"], "max-issues"],
    [["inspect", "a", "--max-issues", "many"], '--max-issues expects a whole number, not "many"'],
    [["inspect", "a", "--output", "b"], "x12 inspect has no option --output"],
    [["read", "a", "--schema", "s", "--json"], "x12 read has no option --json"],
    [["read", "a"], "x12 read needs --schema"],
    [["read", "a", "--schema="], "expect a path"],
    [["acknowledge", "a", "--schema", "s"], "x12 acknowledge needs --control-number"],
    [["acknowledge", "a", "--schema", "s", "--control-number", "0"], "from 1 to 999999999"],
    [["acknowledge", "a", "--schema", "s", "--control-number", "1"], "needs --isa"],
    [["acknowledge", "a", "--schema", "s", "--control-number", "1", "--isa", "a,b"], "needs --isa"],
    [
      ["acknowledge", "a", "--schema", "s", "--control-number", "1", "--isa", "abc,b,c"],
      "needs --isa",
    ],
    [["acknowledge", "a", "--schema", "s", "--control-number", "1000000000"], "not 1000000000"],
    [["read", "a", "--schema", "s", "--output", "b", "--output", "c"], "--output is given twice"],
    [["inspect", "a", "--max-values", "9"], "x12 inspect has no option --max-values"],
  ])("%j is a usage error that says why", async (args, why) => {
    const { status, out, err } = await cli(["x12", ...args]);
    expect([status, out]).toEqual([EXIT.usage, ""]);
    expect(err).toContain(why);
    expect(err).toContain("Usage: libredi x12");
  });

  it("is in the help of the program", async () => {
    expect((await cli(["--help"])).out).toContain("x12 <inspect|read|acknowledge> <file>");
  });
});

describe("the files it is given", () => {
  it.each([
    ["a file that is not there", ["inspect", "nothing.x12"], "cannot read nothing.x12: ENOENT"],
    ["a schema that is not there", ["inspect", ORDER, "--schema", "no.yaml"], "cannot read schema"],
    ["a folder without a schema", ["inspect", ORDER, "--schema", "."], "no schema (*.x12-schema"],
  ])("refuses %s", async (_what, args, why) => {
    const { status, out, err } = await cli(["x12", ...args], { cwd: scratch });
    expect([status, out]).toEqual([EXIT.unreadable, ""]);
    expect(err).toContain(why);
  });

  it("lists everything that is wrong with a schema, with its place", async () => {
    const text = (await readFile(SCHEMA, "utf8"))
      .replace("{ element: order-number, required: true }", "{ element: order-no }")
      .replace("{ element: cut-off }", "{ element: cutoff }");
    await writeFile(join(scratch, "bad.yaml"), text);
    const { status, err } = await cli(["x12", "inspect", ORDER, "--schema", "bad.yaml"], {
      cwd: scratch,
    });
    expect(status).toBe(EXIT.unreadable);
    expect(err).toBe(
      [
        "libredi: bad.yaml is not a schema that can be used:",
        '  /segments/QHD/elements/0/element: there is no element "order-no"',
        '  /segments/QHD/elements/2/element: there is no element "cutoff"',
        "",
      ].join("\n"),
    );
  });

  it("refuses a schema that is not UTF-8, rather than read other codes", async () => {
    const text = (await readFile(SCHEMA, "utf8")).replace("[EACH, CASE]", "[EACH, CASÉ]");
    await writeFile(join(scratch, "latin.yaml"), Buffer.from(text, "latin1"));
    const { status, err } = await cli(["x12", "inspect", ORDER, "--schema", "latin.yaml"], {
      cwd: scratch,
    });
    expect(status).toBe(EXIT.unreadable);
    expect(err).toContain("cannot read schema latin.yaml: ");
  });

  it("refuses two schemas of the same transaction set, and reads one named twice once", async () => {
    const copy = join(scratch, "copy.x12-schema.yaml");
    await writeFile(copy, await readFile(SCHEMA));
    const two = await cli(["x12", "inspect", ORDER, "--schema", SCHEMA, "--schema", scratch]);
    expect(two.status).toBe(EXIT.unreadable);
    expect(two.err).toContain("both describe the transaction set Q50 in the version Q00100");
    await rm(copy);
    const twice = await cli(["x12", "inspect", ORDER, "--schema", SCHEMA, "--schema", SCHEMA]);
    expect(twice.status).toBe(EXIT.ok);
  });
});

describe("x12 inspect", () => {
  it("shows what is in a file, and says that only the envelopes were checked", async () => {
    const { status, out, err } = await cli(["x12", "inspect", ORDER]);
    expect([status, err]).toEqual([EXIT.ok, ""]);
    expect(out.split("\n").slice(1)).toEqual([
      "",
      "Interchange 1: 000000001, QA:SAMPLEBUYER -> QB:SAMPLESELLER",
      "  Group 1: QQQ, version Q00100, number 1",
      "    Transaction set 1: Q50, number 0001",
      "",
      "No error, 0 warnings; no schema was given, so only the file and its envelopes were checked.",
      "",
    ]);
  });

  it("checks the transaction sets against a schema, and says which ones none describes", async () => {
    const text = (await readFile(ORDER, "utf8")).replace("*12*EACH*", "*A*EACH*");
    const wrong = await cli(["x12", "inspect", "-", "--schema", SCHEMA], {
      stdin: new Uint8Array(Buffer.from(text)),
    });
    expect(wrong.status).toBe(EXIT.invalid);
    expect(wrong.out).toContain("<stdin>: ");
    expect(wrong.out).toContain("    Transaction set 1: Q50, number 0001  [1 error]\n");
    expect(wrong.out).toContain("  error INVALID_DATA_TYPE at line 7");
    expect(wrong.out).toContain("1 error, 0 warnings; 1 of 1 transaction set checked");
    const other = await cli(["x12", "inspect", "-", "--schema", SCHEMA], {
      stdin: new Uint8Array(Buffer.from(text.replace("ST*Q50", "ST*Q51"))),
    });
    expect(other.status).toBe(EXIT.ok);
    expect(other.out).toContain("[not checked: no schema describes it]");
    expect(other.out).toContain("0 of 1 transaction set checked against a schema");
  });

  it("says that the check stopped, and how many issues are not listed", async () => {
    const cut = await cli(["x12", "inspect", sample("invalid/unexpected-end-of-file")]);
    expect(cut.status).toBe(EXIT.invalid);
    expect(cut.out).toContain("The check stopped at the last error above");
    const none = await cli([
      "x12",
      "inspect",
      sample("invalid/invalid-character"),
      "--max-issues",
      "0",
    ]);
    expect(none.out).toContain("  ... and 1 more\n");
  });

  it("has nothing to say of an empty file but that it is no X12 file", async () => {
    const { status, out } = await cli(["x12", "inspect", "-"]);
    expect(status).toBe(EXIT.invalid);
    expect(out).toContain("MISSING_ISA");
  });

  it("writes JSON with the same facts", async () => {
    const { status, out } = await cli(["x12", "inspect", ORDER, "--schema", SCHEMA, "--json"]);
    expect(status).toBe(EXIT.ok);
    expect(JSON.parse(out)).toMatchObject({
      schemaVersion: 1,
      valid: true,
      complete: true,
      summaryComplete: true,
      counts: { interchanges: 1, groups: 1, transactionSets: 1, checked: 1, errors: 0 },
      issues: [],
      interchanges: [
        {
          index: 0,
          header: { sender: "SAMPLEBUYER", controlNumber: "000000001" },
          groups: [{ type: "QQQ", transactionSets: [{ type: "Q50", checked: true }] }],
        },
      ],
    });
  });

  it("keeps what a file holds from acting on a terminal", async () => {
    const text = (await readFile(ORDER, "utf8")).replaceAll("0001~", "\u001b[2J‮1~");
    const { out } = await cli(["x12", "inspect", "-"], {
      stdin: new Uint8Array(Buffer.from(text)),
    });
    // biome-ignore lint/suspicious/noControlCharactersInRegex: what must not be there
    expect(out).not.toMatch(/[\x00-\x09\x0b-\x1f‮]/);
  });
});

describe("x12 read", () => {
  it("gives the input of a mapping", async () => {
    const { status, bytes, err } = await cli(["x12", "read", ORDER, "--schema", SCHEMA]);
    expect([status, err]).toEqual([EXIT.ok, ""]);
    expect(JSON.parse(Buffer.from(bytes).toString())).toMatchObject([
      {
        transactionSet: { type: "Q50", controlNumber: "0001" },
        QHD: { e1: "PO-0001", e2: "20301015" },
        line: [{ QLN: { e1: "1", e2: "12", e3: "EACH", e4: { c1: "ITEM-100" } } }],
      },
    ]);
  });

  it("writes to a file that is not there yet", async () => {
    const args = ["x12", "read", ORDER, "--schema", SCHEMA, "--output", "order.json"];
    const first = await cli(args, { cwd: scratch });
    expect([first.status, first.bytes.length]).toEqual([EXIT.ok, 0]);
    expect(JSON.parse(await readFile(join(scratch, "order.json"), "utf8"))).toHaveLength(1);
    const again = await cli(args, { cwd: scratch });
    expect(again.status).toBe(EXIT.failed);
    expect(again.err).toContain(
      "cannot write order.json: it exists already, and is never replaced",
    );
    const nowhere = await cli([...args.slice(0, -1), "no/order.json"], { cwd: scratch });
    expect(nowhere.status).toBe(EXIT.failed);
    expect(nowhere.err).toMatch(
      /^libredi: cannot write no\/order\.json: ENOENT[^.]*'no\/order\.json'\n$/,
    );
    // Nothing of a file that was being written stays behind.
    expect((await readdir(scratch)).filter((name) => name.startsWith(".libredi"))).toEqual([]);
  });

  it("never takes the place of a file, on a file system without links either", async () => {
    const at = (name: string): string => join(scratch, name);
    await writeFile(at("from"), "new");
    await writeFile(at("there"), "old");
    const noLinks = () => Promise.reject(Object.assign(new Error("no links"), { code: "EPERM" }));
    for (const name of [undefined, noLinks]) {
      await expect(takeName(at("from"), at("there"), name)).rejects.toMatchObject({
        code: "EEXIST",
      });
      expect(await readFile(at("there"), "utf8")).toBe("old");
      await takeName(at("from"), at("free"), name);
      expect(await readFile(at("free"), "utf8")).toBe("new");
      await rm(at("free"));
    }
    const full = () => Promise.reject(Object.assign(new Error("full"), { code: "ENOSPC" }));
    await expect(takeName(at("from"), at("free"), full)).rejects.toMatchObject({ code: "ENOSPC" });
  });

  it("fails when the result does not arrive, and does not say that it was written", async () => {
    for (const args of [
      ["read", ORDER, "--schema", SCHEMA],
      ["acknowledge", ORDER, ...ACKNOWLEDGE],
    ]) {
      let err = "";
      const status = await run(["x12", ...args], {
        env: {},
        stdout: () => {},
        stderr: (text) => {
          err += text;
        },
        stdoutBytes: () =>
          Promise.reject(Object.assign(new Error("write EPIPE"), { code: "EPIPE" })),
      });
      expect(status).toBe(EXIT.failed);
      expect(err).toBe("libredi: cannot write to standard output: write EPIPE\n");
    }
  });

  it("says that there is nothing to read, and shows the warnings of what it reads", async () => {
    const none = await cli([
      "x12",
      "read",
      sample("valid/answer-without-group"),
      "--schema",
      SCHEMA,
    ]);
    expect([none.status, none.bytes.length]).toEqual([EXIT.invalid, 0]);
    expect(none.err).toBe("libredi: the file holds no transaction set, and nothing was written\n");
    const text = (await readFile(ORDER, "utf8")).replace(
      "GE*1*1",
      "ST*Q50*0001~\nQHD*PO-2*20301015~\nQPT*BUYER*A~\nQLN*1***I~\nQTL*1~\nSE*6*0001~\nGE*2*1",
    );
    const two = await cli(["x12", "read", "-", "--schema", SCHEMA], {
      stdin: new Uint8Array(Buffer.from(text)),
    });
    expect(two.status).toBe(EXIT.ok);
    expect(two.err).toContain("warning DUPLICATE_CONTROL_NUMBER");
    expect(JSON.parse(Buffer.from(two.bytes).toString())).toHaveLength(2);
  });

  it("refuses a transaction set over the limit, and names the option that raises it", async () => {
    const args = ["x12", "read", ORDER, "--schema", SCHEMA, "--max-values"];
    const { status, err } = await cli([...args, "10"]);
    expect(status).toBe(EXIT.unreadable);
    expect(err).toContain(
      "interchange 1, transaction set at segment 3: the transaction set has more than 10",
    );
    expect(err).toContain("(the option is --max-values)");
    expect((await cli([...args, "100"])).status).toBe(EXIT.ok);
  });

  it("reads nothing of a file with an error, or with a transaction set that no schema describes", async () => {
    const text = await readFile(ORDER, "utf8");
    for (const [edit, why] of [
      [text.replace("*12*EACH*", "*A*EACH*"), "INVALID_DATA_TYPE"],
      [text.replace("ST*Q50", "ST*Q51"), "TRANSACTION_SET_NOT_CHECKED"],
    ] as const) {
      const { status, bytes, err } = await cli(["x12", "read", "-", "--schema", SCHEMA], {
        stdin: new Uint8Array(Buffer.from(edit)),
      });
      expect([status, bytes.length]).toEqual([EXIT.invalid, 0]);
      expect(err).toContain(why);
      expect(err).toContain("the file is not read");
    }
  });
});

describe("x12 acknowledge", () => {
  it("writes the answer, and says what was decided and which number comes next", async () => {
    const { status, bytes, err } = await cli(["x12", "acknowledge", ORDER, ...ACKNOWLEDGE]);
    expect(status).toBe(EXIT.ok);
    const text = Buffer.from(bytes).toString();
    expect(text).toMatch(
      /^ISA\*Q0\*.*\*QB\*SAMPLESELLER {3}\*QA\*SAMPLEBUYER .*\*000000041\*Q\*Q\*:~/,
    );
    expect(text).toContain("~QRT*0001*TAKEN*Q50~");
    expect(text).toMatch(/~IEA\*1\*000000041~$/);
    expect(err).toBe(
      "Interchange 1 (000000001): accepted: 1 of 1 transaction set accepted\nThe last control number used is 42.\n",
    );
  });

  it("rejects what no schema describes, and a file with an error", async () => {
    const text = await readFile(ORDER, "utf8");
    for (const [edit, why] of [
      [text.replace("*12*EACH*", "*A*EACH*"), "1 error"],
      [text.replace("ST*Q50", "ST*Q51"), "1 not checked, as no schema describes them"],
    ] as const) {
      const { status, bytes, err } = await cli(["x12", "acknowledge", "-", ...ACKNOWLEDGE], {
        stdin: new Uint8Array(Buffer.from(edit)),
      });
      expect(status).toBe(EXIT.invalid);
      expect(Buffer.from(bytes).toString()).toContain("*REFUSED");
      expect(err).toContain(
        `Interchange 1 (000000001): rejected: 0 of 1 transaction set accepted, ${why}\n`,
      );
    }
  });

  it("uses no number for an answer that it does not write", async () => {
    const good = await readFile(ORDER, "utf8");
    // The receiver of the first one is blank, so that its answer would have no sender.
    const text = good.replace("SAMPLESELLER   ", " ".repeat(15)) + good;
    const { status, bytes, err } = await cli(["x12", "acknowledge", "-", ...ACKNOWLEDGE], {
      stdin: new Uint8Array(Buffer.from(text)),
    });
    expect(status).toBe(EXIT.invalid);
    expect(err).toContain("Interchange 1 (000000001): NO ANSWER, its answer would not be valid: ");
    expect(err).toContain("The last control number used is 42.\n");
    expect(Buffer.from(bytes).toString()).toContain("*000000041*Q*Q*:~");
  });

  it("does not go past the last control number there is", async () => {
    const args = ["--schema", SCHEMA, "--control-number", "999999999", "--isa", "Q0,Q0,Q"];
    const { status, bytes, err } = await cli(["x12", "acknowledge", ORDER, ...args]);
    expect([status, bytes.length]).toEqual([EXIT.usage, 0]);
    expect(err).toContain("the answers need the control numbers 999999999 to 1000000000");
  });

  it("answers what it could read of a file that is cut, and says so", async () => {
    const good = await readFile(ORDER, "utf8");
    const { status, bytes, err } = await cli(["x12", "acknowledge", "-", ...ACKNOWLEDGE], {
      stdin: new Uint8Array(Buffer.from(`${good}ISA*cut`)),
    });
    expect(status).toBe(EXIT.invalid);
    expect(bytes.length).toBeGreaterThan(0);
    expect(err).toContain("Interchange 1 (000000001): accepted: 1 of 1");
    expect(err).toContain("what comes after the last error is in no answer");
  });

  it("writes nothing for an acknowledgement, and says why", async () => {
    const { bytes } = await cli(["x12", "acknowledge", ORDER, ...ACKNOWLEDGE]);
    const again = await cli(["x12", "acknowledge", "-", ...ACKNOWLEDGE], { stdin: bytes });
    expect([again.status, again.bytes.length]).toEqual([EXIT.invalid, 0]);
    expect(again.err).toContain("it holds acknowledgements only, which are never acknowledged");
    expect(again.err).toContain("No answer was written.");
  });

  it("needs one layout", async () => {
    const schema = parse(await readFile(SCHEMA, "utf8"));
    delete schema.acknowledgement;
    await writeFile(join(scratch, "none.json"), JSON.stringify(schema));
    const args = ["--schema", "none.json", "--control-number", "1", "--isa", "Q0,Q0,Q"];
    const { status, err } = await cli(["x12", "acknowledge", ORDER, ...args], { cwd: scratch });
    expect(status).toBe(EXIT.unreadable);
    expect(err).toContain("none of the schemas has an `acknowledgement`");
  });
});

/** The path of a mapping both ways, from a file to the canonical document and back. */
describe("the examples of mappings for X12", () => {
  const mapping = async (name: string): Promise<MappingDocument> =>
    readMapping(await readFile(at(`contracts/mapping/examples/${name}.mapping.yaml`), "utf8"));

  it("read a file into a canonical order, and write it as a file that is valid again", async () => {
    const schemas = [loadSchema(parse(await readFile(SCHEMA, "utf8")))];
    const [inbound, outbound] = [await mapping("x12-to-order"), await mapping("order-to-x12")];
    const settings = {
      sender: { qualifier: "QA", id: "SAMPLEBUYER" },
      receiver: { qualifier: "QB", id: "SAMPLESELLER" },
      preparedAt: new Date("2030-10-15T08:30:00Z"),
      version: "00000",
      usage: "Q",
      agreement: {
        authorization: { qualifier: "Q0" },
        password: { qualifier: "Q0" },
        acknowledgementRequest: "Q",
      },
      schemas,
    };
    const file = (document: TransactionSetDocument): Uint8Array =>
      buildInterchange({
        ...settings,
        controlNumber: "1",
        groups: [
          {
            sender: "BUYERAPP",
            receiver: "SELLERAPP",
            controlNumber: "1",
            agency: "Q",
            version: "Q00100",
            transactionSets: [{ type: "Q50", controlNumber: "0001", document }],
          },
        ],
      });
    const documents = (bytes: Uint8Array): TransactionSetDocument[] => {
      expect(validate(bytes, { schemas }).issues).toEqual([]);
      return [...readTransactionSets(bytes)].map((set) => readDocument(set, schemas));
    };

    // The input of the fixture is what the reader gives for the file it is written as.
    const fixture = must(inbound.fixtures[0]);
    const [document] = documents(file(fixture.input as TransactionSetDocument));
    expect(document).toEqual(fixture.input);
    const order = await compileMapping(inbound).run(document);
    expect(order).toEqual(fixture.expected);

    const written = await compileMapping(outbound).run(order);
    const [again] = documents(file(written as TransactionSetDocument));
    const back = (await compileMapping(inbound).run(again)) as Record<string, unknown>;
    expect(back["documentNumber"]).toBe("PO-0001");
    expect(back["lines"]).toMatchObject([
      { quantity: { value: "12", unit: "PCE" }, unitPrice: { amount: "12.50" } },
      { quantity: { value: "3.5", unit: "CS" }, unitPrice: { amount: "0.05" } },
    ]);
  });
});
