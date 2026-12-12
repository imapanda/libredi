import { parse } from "yaml";
import despatchCsv from "./examples/des-0001.csv?raw";
import desadvMapping from "./examples/desadv.mapping.yaml?raw";
import despatchMapping from "./examples/despatch.mapping.yaml?raw";
import ordersMapping from "./examples/orders.mapping.yaml?raw";
import ordersEdi from "./examples/po-0100.edi?raw";

/**
 * The example flows the guide offers. They are copies of examples/flows/<id>/ of the repository:
 * the console image is built without that folder, and a test checks that each copy equals its
 * original byte for byte (examples.test.ts). All the data is fictitious.
 */
export interface ExampleFlow {
  readonly id: "orders-to-csv" | "csv-to-desadv";
  /** The name of the flow, as in the flow.yaml of the example. */
  readonly flowName: string;
  readonly direction: "inbound" | "outbound";
  readonly messageType: string;
  readonly messageVersion: string;
  readonly associationCode: string;
  /** The mappings of the flow, in order, as YAML text. */
  readonly mappings: readonly { readonly file: string; readonly text: string }[];
  /** The first fixture: a file the flow can process. */
  readonly fixture: { readonly fileName: string; readonly text: string };
}

export const EXAMPLES: readonly ExampleFlow[] = [
  {
    id: "orders-to-csv",
    flowName: "Distributor orders to the ERP",
    direction: "inbound",
    messageType: "ORDERS",
    messageVersion: "D96A",
    associationCode: "",
    mappings: [{ file: "orders.mapping.yaml", text: ordersMapping }],
    fixture: { fileName: "po-0100.edi", text: ordersEdi },
  },
  {
    id: "csv-to-desadv",
    flowName: "ERP despatches to the distributor",
    direction: "outbound",
    messageType: "DESADV",
    messageVersion: "D96A",
    associationCode: "EAN007",
    mappings: [
      { file: "despatch.mapping.yaml", text: despatchMapping },
      { file: "desadv.mapping.yaml", text: desadvMapping },
    ],
    fixture: { fileName: "des-0001.csv", text: despatchCsv },
  },
];

/** A mapping read from its YAML text: its name and its document. */
export function readMapping(text: string): { name: string; document: Record<string, unknown> } {
  const document = parse(text) as Record<string, unknown>;
  return { name: String(document["name"]), document };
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
