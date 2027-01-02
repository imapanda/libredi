import { acknowledge, type ParseError, parseMessages, readContrl, validate } from "../index.ts";
import { corpusRegistries } from "./corpus-registry.ts";
import { bytesOf, contrlOf } from "./helpers.ts";

/*
 * Reads one file of a few megabytes that is made of one thing only, and prints what came of it:
 * limits.test.ts runs this in a process of its own with little memory, where making an object too
 * many for each byte ends the process instead of the test.
 *
 *   node --max-old-space-size=128 limits-run.ts <name>
 */

const MILLION = 1_000_000;
const UNB = "UNB+UNOA:3+S:14+R:14+300101:0830+REF1'";
const order = (body: string) => `${UNB}UNH+1+ORDERS:D:96A:UN'${body}UNT+3+1'UNZ+1+REF1'`;
const contrl = (body: string) => contrlOf(body, UNB.replace("REF1", "C1"));
/** `text` as often as `total` bytes hold it. */
const filled = (text: string, total: number) => text.repeat(Math.floor(total / text.length));

const FILES: Readonly<Record<string, () => string>> = {
  "components of a sender": () =>
    `UNB+UNOA:3+S${":A".repeat(MILLION)}+R:14+300101:0830+REF1'UNZ+0+REF1'`,
  "characters of a recipient": () =>
    `UNB+UNOA:3+S:14+${"R".repeat(8 * MILLION)}+300101:0830+REF1'UNZ+0+REF1'`,
  "components of an element": () => order(`BGM+220${":".repeat(MILLION)}A'`),
  "elements of a segment": () => order(`BGM+220${"+".repeat(MILLION)}A'`),
  "segments with as many components as they may have": () =>
    order(filled(`BGM+${":".repeat(65_000)}A'`, 1_300_000)),
  "senders with as many components as they may have": () =>
    filled(`UNB+UNOA:3+S${":".repeat(65_000)}'`, 12 * MILLION),
  "segments of a message": () => order("ABC'".repeat(2 * MILLION)),
  "segments outside messages": () => `${UNB}${"ABC'".repeat(2 * MILLION)}UNZ+0+REF1'`,
  "UNA strings": () => "UNA:+.? '".repeat(1_500_000),
  interchanges: () => "UNZ'".repeat(2 * MILLION),
  messages: () => `${UNB}${"UNH'".repeat(2 * MILLION)}`,
  "units of four bytes": () => `${UNB}UNH+1+X:D:96A:UN'${"UNZ'".repeat(3 * MILLION)}`,
  "groups of nothing": () => `${UNB}${"UNG'".repeat(2 * MILLION)}`,
  "long values of an envelope": () =>
    filled(
      `UNB+UNOA:3+${"S".repeat(20_000)}:14+${"R".repeat(20_000)}:14+300101:0830+${"C".repeat(20_000)}'` +
        `UNH+${"M".repeat(20_000)}+ORDERS:D:96A:UN'UNT+2+1'UNZ+1+1'`,
      12 * MILLION,
    ),
  "long values of a CONTRL": () =>
    filled(
      contrl(`UCI+${"C".repeat(900)}+A+B+7'${`UCM+${"M".repeat(900)}+A+7'`.repeat(100)}`),
      12 * MILLION,
    ),
  "invalid characters": () => filled(order("FTX+\xc9'".repeat(1000)), 8 * MILLION),
  "UCI of a CONTRL": () => filled(contrl("UCI+1+A+B+7'".repeat(1000)), 8 * MILLION),
  "UCM of a CONTRL": () =>
    filled(contrl(`UCI+1+A+B+7'${"UCM+1+A:B:C:D+7'".repeat(1000)}`), 8 * MILLION),
  "UCD of a CONTRL": () =>
    filled(contrl(`UCI+1+A+B+7'UCM+1+A+4'UCS+1'${"UCD+1'".repeat(100_000)}`), 8 * MILLION),
  "components of a UCI": () =>
    filled(contrl(`UCI+1+A${":".repeat(65_000)}+B+7'`.repeat(10)), 12 * MILLION),
};

/** The names of the files, for the test that runs them all. */
export const LIMIT_FILES = Object.keys(FILES);

/** What the engine says of a file. */
export interface LimitResult {
  /** The code of the issue that stopped the validation, if one did. */
  readonly stop: string | null;
  readonly issueCount: number;
  readonly complete: boolean;
  /** Interchanges and messages that a CONTRL could be written for. */
  readonly records: number;
  /** The code of what is wrong, first of all, when it is read as a CONTRL. */
  readonly stopped: string | null;
  /** The code of what stopped the parser alone, which judges nothing. */
  readonly parse: string | null;
}

function parse(bytes: Uint8Array): string | null {
  try {
    for (const _item of parseMessages(bytes).items()) {
      // Each is dropped: only the end matters.
    }
    return null;
  } catch (error) {
    return (error as ParseError).code;
  }
}

function run(name: string): LimitResult {
  const bytes = bytesOf((FILES[name] as () => string)());
  const report = validate(bytes, { registries: corpusRegistries, summary: true });
  const { interchanges } = acknowledge(bytes, { reference: "C1", always: true });
  const reading = readContrl(bytes);
  return {
    stop: report.stopped?.code ?? null,
    issueCount: report.issueCount,
    complete: report.complete,
    records: interchanges.reduce((n, { summary }) => n + 1 + summary.messages.length, 0),
    stopped: reading.stopped?.code ?? null,
    parse: parse(bytes),
  };
}

const [, script, name] = process.argv;
if (script !== undefined && import.meta.url.endsWith(script.replaceAll("\\", "/")) && name) {
  process.stdout.write(JSON.stringify(run(name)));
}
