import { parse } from "yaml";
import desadvFlow from "./examples/csv-to-desadv.flow.yaml?raw";
import despatchCsv from "./examples/des-0001.csv?raw";
import desadvMapping from "./examples/desadv.mapping.yaml?raw";
import despatchFormat from "./examples/despatch.csv.yaml?raw";
import despatchMapping from "./examples/despatch.mapping.yaml?raw";
import ordersFormat from "./examples/orders.csv.yaml?raw";
import ordersMapping from "./examples/orders.mapping.yaml?raw";
import ordersFlow from "./examples/orders-to-csv.flow.yaml?raw";
import ordersEdi from "./examples/po-0100.edi?raw";

/**
 * The example flows the guide offers. They are copies of examples/flows/<id>/ of the repository:
 * the console image is built without that folder, and a test checks that each copy equals its
 * original byte for byte (examples.test.ts). All the data is fictitious.
 */
export interface ExampleFlow {
  readonly id: "orders-to-csv" | "csv-to-desadv";
  /** The name of the flow, from its flow.yaml. */
  readonly flowName: string;
  readonly direction: "inbound" | "outbound";
  readonly messageType: string;
  readonly messageVersion: string;
  /** UNH 0057 of the flow.yaml's `message`, or empty. */
  readonly associationCode: string;
  /** The mappings of the flow, in the order of its flow.yaml, as YAML text. */
  readonly mappings: readonly { readonly file: string; readonly text: string }[];
  /**
   * What the worker needs that a column does not say, as `libredi flow import` stores it
   * (contracts/flow, "In the database"): the ERP format as a document, the envelope of an
   * outbound flow, and the agency of UNH when the flow.yaml gives one.
   */
  readonly settings: Readonly<Record<string, unknown>>;
  /** The first fixture: a file the flow can process. */
  readonly fixture: { readonly fileName: string; readonly text: string };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A YAML document that must be a mapping of keys. */
function readObject(text: string, what: string): Record<string, unknown> {
  const document: unknown = parse(text);
  if (!isObject(document)) throw new Error(`${what} is not a YAML mapping`);
  return document;
}

/** An example from its flow.yaml and the files it names, as the guide bundles them. */
function example(
  id: ExampleFlow["id"],
  flowText: string,
  files: Readonly<Record<string, string>>,
  fixture: ExampleFlow["fixture"],
): ExampleFlow {
  const flow = readObject(flowText, `${id}/flow.yaml`);
  const named = (file: unknown): string => {
    const text = typeof file === "string" ? files[file] : undefined;
    if (text === undefined) throw new Error(`${id}/flow.yaml names ${String(file)}, not bundled`);
    return text;
  };
  const mappings = (Array.isArray(flow["mappings"]) ? flow["mappings"] : []).map((file) => ({
    file: String(file),
    text: named(file),
  }));
  // The partner's message is that of the mapping on the EDIFACT side, as `libredi flow import`
  // reads it: its direction, type and directory (D.96A, as the worker matches UNH).
  const edifact = mappings
    .map(({ text }) => readObject(text, `a mapping of ${id}`)["flow"])
    .find(
      (side) =>
        isObject(side) && isObject(side["message"]) && side["message"]["syntax"] === "edifact",
    ) as { direction?: unknown; message: Record<string, unknown> } | undefined;
  if (edifact === undefined) throw new Error(`${id} has no mapping of an EDIFACT message`);
  const message = isObject(flow["message"]) ? flow["message"] : {};
  const agency = message["agency"];
  return {
    id,
    flowName: String(flow["name"]),
    direction: edifact.direction === "outbound" ? "outbound" : "inbound",
    messageType: String(edifact.message["type"]),
    messageVersion: String(edifact.message["version"]),
    associationCode:
      typeof message["associationCode"] === "string" ? message["associationCode"] : "",
    mappings,
    settings: {
      format: readObject(named(flow["format"]), `${id}/${String(flow["format"])}`),
      ...(isObject(flow["envelope"]) ? { envelope: flow["envelope"] } : {}),
      ...(typeof agency === "string" ? { message: { agency } } : {}),
    },
    fixture,
  };
}

export const EXAMPLES: readonly ExampleFlow[] = [
  example(
    "orders-to-csv",
    ordersFlow,
    { "orders.mapping.yaml": ordersMapping, "orders.csv.yaml": ordersFormat },
    { fileName: "po-0100.edi", text: ordersEdi },
  ),
  example(
    "csv-to-desadv",
    desadvFlow,
    {
      "despatch.mapping.yaml": despatchMapping,
      "desadv.mapping.yaml": desadvMapping,
      "despatch.csv.yaml": despatchFormat,
    },
    { fileName: "des-0001.csv", text: despatchCsv },
  ),
];

/**
 * The character set that carries an identifier: UNOA its capitals, digits and a few signs; UNOC the
 * rest of ASCII; UNOW anything, in UTF-8, which is how the guide sends its file.
 */
const levelOf = (text: string): "UNOA" | "UNOC" | "UNOW" =>
  /^[A-Z0-9 .,()/=-]*$/.test(text) ? "UNOA" : /^[ -~]*$/.test(text) ? "UNOC" : "UNOW";

/**
 * An example file of a partner, sent by the partner of this installation (#666): its identifier is
 * the sender of UNB, without which the worker refuses the file (`SENDER_NOT_PARTNER`). The rest of
 * the file, fictitious, is the example's. Its service characters are the default ones.
 */
export function sentBy(
  text: string,
  sender: { readonly value: string; readonly qualifier: string },
): string {
  const escaped = (part: string) => part.replace(/[?+:']/g, "?$&");
  const party = [sender.value, sender.qualifier].filter((part) => part !== "").map(escaped);
  return text.replace(
    /^UNB\+UNOA:(\d)\+[^+]*/m,
    (_, version: string) =>
      `UNB+${levelOf(sender.value + sender.qualifier)}:${version}+${party.join(":")}`,
  );
}

/** The example of this id: the guide's select offers only those of EXAMPLES. */
export function exampleOf(id: ExampleFlow["id"]): ExampleFlow {
  const found = EXAMPLES.find((candidate) => candidate.id === id);
  if (found === undefined) throw new Error(`there is no example ${id}`);
  return found;
}

/** A mapping read from its YAML text: its name and its document. */
export function readMapping(text: string): { name: string; document: Record<string, unknown> } {
  const document = readObject(text, "a bundled mapping");
  const name = document["name"];
  if (typeof name !== "string" || name === "") throw new Error("a bundled mapping has no name");
  return { name, document };
}

/** JSON with its keys sorted, to compare two documents whatever the order of their keys. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
