import { deliveryNameRule } from "./generated/delivery-name.ts";

/*
 * The file names a delivery may have: one rule, that of contracts/jobs/transport-deliver.schema.json,
 * read from the contract itself. The worker checks the name of each file it sends with it, and the
 * api the names a flow would give when the flow is saved (#637), so that a name every delivery
 * would refuse is refused before a message meets it.
 */

/**
 * The longest file name a delivery may have, in bytes of UTF-8: what the connectors take
 * (services/connectors/internal/dropfolder). A JSON Schema counts characters, not bytes.
 */
export const MAX_DELIVERY_NAME_BYTES = 200;

const allowed = new RegExp(deliveryNameRule.pattern, "u");
const refused = deliveryNameRule.refused.map((pattern) => new RegExp(pattern, "u"));

/** What a name may break of the contract, in the order it is said (#654). The contract decides. */
const REASONS: readonly (readonly [RegExp, string])[] = [
  [/[/\\:*?"<>|]/u, 'has a character Windows refuses (/ \\ : * ? " < > |)'],
  [/\p{Cc}/u, "has a control character"],
  [
    /[\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/u,
    "has an invisible character, which could make it read as another name",
  ],
  [/^[ .]|[ .]$/u, "starts or ends with a space or a dot"],
];

/**
 * Which rule a file name breaks, as the end of a sentence about it, or undefined when a delivery may
 * have it. Never the name itself, which can hold values of a document (#435).
 */
export function deliveryNameProblem(name: string): string | undefined {
  const bytes = new TextEncoder().encode(name).byteLength;
  if (bytes > MAX_DELIVERY_NAME_BYTES) {
    return `is ${bytes} bytes of UTF-8, more than ${MAX_DELIVERY_NAME_BYTES}`;
  }
  if (name === "") return "is empty";
  const follows =
    name.isWellFormed() &&
    [...name].length <= deliveryNameRule.maxLength &&
    allowed.test(name) &&
    !refused.some((pattern) => pattern.test(name));
  if (follows) return undefined;
  const reason = REASONS.find(([rule]) => rule.test(name))?.[1];
  if (reason !== undefined) return reason;
  return refused.some((pattern) => pattern.test(name))
    ? "is a name Windows reserves (CON, NUL, COM1...)"
    : "has a character that not every system keeps";
}

/** `orders.csv` for message `id`: `orders-<id>.csv`; a name without extension gets `-<id>`. */
export function perMessageName(name: string, id: string): string {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? `${name}-${id}` : `${name.slice(0, dot)}-${id}${name.slice(dot)}`;
}

/** As long as the id of any message. */
const SOME_ID = "00000000-0000-7000-8000-000000000000";

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** An electronic invoice has the name its writer gives: its flow's `outputName` is not read. */
const namesItsFiles = (format: unknown) => isObject(format) && format["format"] === "einvoice";

/**
 * Why the files an inbound flow writes for the ERP could never be delivered, as a sentence that
 * names the setting and the rule, or undefined when they can: the names of the files of its CSV or
 * fixed-width format, or the `outputName` of its JSON or XML one, with the id of the message that
 * `fileNames` adds. What is not a flow's settings (a format of another shape) is for other checks.
 */
export function flowFileNamesProblem(
  settings: Readonly<Record<string, unknown>>,
): string | undefined {
  const { format, outputName, fileNames } = settings;
  const names: [where: string, name: string][] = [];
  if (isObject(format) && Array.isArray(format["files"])) {
    for (const [index, file] of format["files"].entries()) {
      if (isObject(file) && typeof file["name"] === "string") {
        names.push([`settings.format.files[${index}].name`, file["name"]]);
      }
    }
  } else if (typeof outputName === "string" && !namesItsFiles(format)) {
    names.push(["settings.outputName", outputName]); // without one, the worker's own, output.json
  }
  for (const [where, name] of names) {
    const perMessage = fileNames !== "as-configured"; // as the worker reads it
    const problem = deliveryNameProblem(perMessage ? perMessageName(name, SOME_ID) : name);
    if (problem !== undefined) {
      const added = perMessage ? "with the id of its message (settings.fileNames), " : "";
      return `${where} cannot name a file that is delivered: ${added}it ${problem}.`;
    }
  }
  return undefined;
}
