// Makes the fictitious EDIFACT files of the end-to-end scenarios (e2e/pilot.sh), on its standard
// output:
//
//   node e2e/edi.mjs order --sender 9520000000059 --reference PI000001 --number PO-0001 \
//     [--acknowledge] [--broken]
//     the reference order of examples/flows/orders-to-csv, from that sender. --acknowledge asks
//     for a CONTRL (UNB 0031); --broken writes a line number that is not a number.
//   node e2e/edi.mjs orders --sender 9520000000059 --reference PI000002 --number PO-BIG \
//     --lines 90 --descriptions 9 --bytes 52428800
//     one interchange of exactly that many bytes, of valid orders of that many lines each (99 at
//     most) and descriptions a line (9 at most): the limits of the test registries.
//     `--describe` prints its number of orders and of lines instead.
//   node e2e/edi.mjs contrl --file desadv.edi --reference CT000001 [--reject]
//     the CONTRL a partner sends back for an interchange it received, accepting or rejecting it.
//   node e2e/edi.mjs contrls --from <folder> --to <folder> --reference A01
//     a CONTRL accepting each DESADV of a folder, each in a file of its own.
//
// Fictitious data only.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { acknowledge } from "../packages/edifact/src/index.ts";
import { corpusRegistries } from "../packages/edifact/src/testing/corpus-registry.ts";
import { ordersOfSize } from "./orders.mjs";

const fixture = join(import.meta.dirname, "../examples/flows/orders-to-csv/fixtures/po-0100.edi");

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    sender: { type: "string" },
    reference: { type: "string" },
    number: { type: "string" },
    acknowledge: { type: "boolean" },
    broken: { type: "boolean" },
    lines: { type: "string" },
    descriptions: { type: "string", default: "1" },
    bytes: { type: "string" },
    describe: { type: "boolean" },
    file: { type: "string" },
    reject: { type: "boolean" },
    from: { type: "string" },
    to: { type: "string" },
  },
});

function required(name) {
  const value = values[name];
  if (value === undefined) {
    console.error(`edi.mjs ${positionals[0] ?? ""}: --${name} is missing`);
    process.exit(2);
  }
  return value;
}

/** The reference order, from another sender and under other numbers. */
function order() {
  const text = readFileSync(fixture, "latin1")
    .replaceAll("9520000000011", required("sender"))
    .replaceAll("IC000101", required("reference"))
    .replaceAll("PO-0100", required("number"));
  const asked = values.acknowledge ? text.replace(/^(UNB\+.*)'$/m, "$1++++1'") : text;
  return values.broken ? asked.replace("LIN+1++", "LIN+ONE++") : asked;
}

/** One interchange of exactly `--bytes` bytes, or the number of its orders and lines. */
function orders() {
  const { text, count, lines } = ordersOfSize({
    sender: required("sender"),
    reference: required("reference"),
    number: required("number"),
    lines: Number(required("lines")),
    descriptions: Number(values.descriptions),
    bytes: Number(required("bytes")),
  });
  return values.describe ? `${count} ${lines}\n` : text;
}

/** The partner's answer to an interchange it received. */
function answerTo(file, reference) {
  const answer = acknowledge(readFileSync(file), {
    reference,
    always: true,
    rejected: values.reject === true,
    // Its message refused for a value of it (code 12 of ISO 9735).
    refusedMessage: () => (values.reject === true ? "12" : null),
    validate: { registries: corpusRegistries },
  }).interchanges[0];
  if (!answer?.contrl) {
    console.error(`edi.mjs: ${file} holds no interchange to answer`);
    process.exit(1);
  }
  return Buffer.from(answer.contrl);
}

const contrl = () => answerTo(required("file"), required("reference"));

/** An answer to each DESADV of a folder: the CONTRL beside them are answers to the partner. */
function contrls() {
  const from = required("from");
  const despatches = readdirSync(from)
    .filter((name) => name.endsWith(".edi"))
    .map((name) => join(from, name))
    .filter((file) => readFileSync(file, "latin1").includes("+DESADV:"));
  despatches.forEach((file, i) => {
    const reference = `${required("reference")}${String(i + 1).padStart(5, "0")}`;
    writeFileSync(join(required("to"), `contrl-${reference}.edi`), answerTo(file, reference));
  });
  return "";
}

const commands = { order, orders, contrl, contrls };
const command = commands[positionals[0]];
if (command === undefined) {
  console.error(`Usage: node e2e/edi.mjs ${Object.keys(commands).join("|")} ...`);
  process.exit(2);
}
const output = command();
process.stdout.write(typeof output === "string" ? Buffer.from(output, "latin1") : output);
