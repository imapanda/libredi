import { mkdir, readFile, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { acknowledge, type RegistryView } from "@libredi/edifact";
import { type CliContext, EXIT, run } from "../run.ts";
import {
  type BusinessDay,
  business,
  type Customer,
  customers,
  type Despatch,
  type Invoice,
  ordersInterchange,
  SUPPLIER,
} from "./business.ts";
import {
  acknowledgement,
  despatchInterchange,
  invoiceInterchange,
  type Mistakes,
  orderFile,
} from "./provider.ts";

/*
 * A rehearsal of the shadow pilot, on a fictitious business: its folder is laid out as the one of
 * docs/pilot.md, Libredi's side is made by `libredi convert` with the reference flows and by its
 * CONTRLs, the provider's side by provider.ts, and the days are compared as cron would. It shows
 * the daily comparison and the report at work before any real file, and that they find what the
 * provider gets wrong and nothing else.
 */

const FLOWS = fileURLToPath(new URL("../../../../examples/flows/", import.meta.url));

export interface Rehearsal {
  readonly folder: string;
  /** The folder of the registries built from the directories, with D.96A. */
  readonly registry: string;
  /** The same D.96A, to check what the CONTRLs answer. */
  readonly views: readonly RegistryView[];
  readonly start: string;
  readonly days: number;
  readonly customers: number;
  /** Orders a day, from each customer. */
  readonly orders: number;
  readonly mistakes: (days: readonly BusinessDay[]) => Mistakes;
}

const comma = (cents: number) => (cents / 100).toFixed(2).replace(".", ",");

/** The despatches of a day as the ERP exports them. */
const despatchesFile = (despatches: readonly Despatch[]) =>
  `${[
    "despatch_number,despatch_date,delivery_date,order_number,supplier_gln,buyer_gln,ship_to_gln,sscc,line,gtin,quantity,unit,batch",
    ...despatches.flatMap(({ number, date, delivery, sscc, order }) =>
      order.lines.map((line) =>
        [
          number,
          date,
          delivery,
          order.number,
          SUPPLIER.gln,
          order.customer.gln,
          order.customer.shipTo,
          sscc,
          line.number,
          line.product.gtin,
          line.quantity,
          "PCE",
          "",
        ].join(","),
      ),
    ),
  ].join("\n")}\n`;

/** An invoice as the ERP exports it. */
function invoiceFile({ number, date, due, despatch, taxes, net, tax, gross }: Invoice): string {
  const { order } = despatch;
  const rate = (thousandths: number) => String(thousandths / 10).replace(".", ",");
  const { gln, shipTo } = order.customer;
  const parties = [SUPPLIER.gln, SUPPLIER.vat, gln, shipTo];
  const totals = [comma(net), comma(tax), comma(gross)];
  const rows = [
    ["H", "INV", number, date, despatch.delivery, ...parties, order.number, despatch.number, ""]
      .concat("EUR", totals, due)
      .join(";"),
    ...order.lines.map((line) => {
      const { gtin, code, price, rate: vat } = line.product;
      const amounts = [comma(price), comma(line.amount), rate(vat)];
      return ["L", line.number, gtin, code, line.quantity, "PCE", ...amounts].join(";");
    }),
    ...taxes.map(({ rate: vat, base, tax }) => ["T", rate(vat), comma(base), comma(tax)].join(";")),
  ];
  return `﻿${rows.join("\r\n")}\r\n`;
}

/** The flow file of an outbound reference flow for a customer: the reference's, to its GLN. */
async function flowFor(folder: string, flow: string, customer: Customer): Promise<string> {
  const reference = join(FLOWS, flow);
  const text = await readFile(join(reference, "flow.yaml"), "utf8");
  const own = text
    .replace(/recipient: \{ id: "[0-9]+"/, `recipient: { id: "${customer.gln}"`)
    .replace(/^fixtures:[\s\S]*$/m, "")
    .replace(/^ {2}- ([a-z-]+\.mapping\.yaml)$/gm, (_, name) => `  - ${join(reference, name)}`)
    .replace(/^format: (.+)$/m, (_, name) => `format: ${join(reference, name)}`);
  const path = join(folder, "flows", `${flow}-${customer.name}.yaml`);
  await writeFile(path, own);
  return path;
}

/** The pilot file of the rehearsal: each customer's four flows, and the criteria. */
function pilotFile(rehearsal: Rehearsal, all: readonly Customer[]): string {
  const messages = (customer: Customer, name: string, type: string, rules = "") => `
  - name: ${name}-${customer.name}
    partner: ${customer.name}
    edifact: [${type}]
    ours: shadow/production/${customer.name}
    theirs: theirs/${customer.name}${rules}`;
  const hour = `
    rules:
      - { rule: document-time, reason: the provider writes the hour in the date of its documents }`;
  const order = `
      - { rule: qualified-order, reason: the provider writes the despatch before the order }`;
  return `# The pilot of a rehearsal: fictitious customers and files.
reports: reports
timeZone: Europe/Paris
log: differences.yaml
criteria:
  start: ${rehearsal.start}
  busiestWeekday: monday
  types: [ORDERS, DESADV, INVOIC]
  inbound: [${all.map(({ name }) => `inbound/${name}`).join(", ")}]
  partners:
${all.map(({ name }) => `    - { name: ${name}, exchanges: [ORDERS, DESADV, INVOIC] }`).join("\n")}
# Nothing is despatched on the first day.
quiet:
  - { date: ${rehearsal.start}, reason: the first orders are despatched the day after }
flows:${all
    .map(
      (customer) => `
  - name: orders-${customer.name}
    partner: ${customer.name}
    flow: ${join(FLOWS, "orders-to-csv/flow.yaml")}
    ours: shadow/production/erp-${customer.name}
    theirs: theirs/erp-${customer.name}
    pairBy: header.ORDER_NO${messages(customer, "despatches", "DESADV", hour)}${messages(customer, "invoices", "INVOIC", hour + order)}${messages(customer, "contrls", "CONTRL")}`,
    )
    .join("")}
`;
}

/**
 * Lays the pilot out in `folder`, which must be empty, with the files of both sides for every day;
 * returns the business, and what the provider got wrong in it.
 */
export async function layOut(
  rehearsal: Rehearsal,
): Promise<{ readonly days: BusinessDay[]; readonly mistakes: Mistakes }> {
  const { folder, registry } = rehearsal;
  const all = customers(rehearsal.customers);
  const days = business({ ...rehearsal, customers: all });
  const mistakes = rehearsal.mistakes(days);
  const write = async (path: string, content: string | Uint8Array, day?: string) => {
    const full = join(folder, path);
    await mkdir(join(full, ".."), { recursive: true });
    await writeFile(full, content);
    // Libredi's files belong to the day they were delivered on.
    if (day !== undefined) await utimes(full, new Date(`${day}T10:00Z`), new Date(`${day}T10:00Z`));
  };
  let error = "";
  const context: CliContext = {
    env: {},
    cwd: folder,
    stdout: () => {},
    stderr: (text) => {
      error += text;
    },
  };
  /** `libredi convert`, as the worker would run the flow; the file is then of that day. */
  const convert = async (input: string, flow: string, output: string, day: string, own = "") => {
    await mkdir(join(folder, output, ".."), { recursive: true });
    const status = await run(
      ["convert", join(folder, input), "--flow", flow, "--registry", registry].concat(
        ["--output", join(folder, output)],
        own === "" ? [] : ["--reference", own, "--prepared-at", `${day}T10:00`],
      ),
      context,
    );
    if (status !== EXIT.ok) throw new Error(`cannot convert ${input}: ${error}`);
    await utimes(join(folder, output), new Date(`${day}T10:00Z`), new Date(`${day}T10:00Z`));
  };
  await mkdir(join(folder, "flows"), { recursive: true });
  await write("pilot.yaml", pilotFile(rehearsal, all));
  await write("differences.yaml", "# Nothing explained yet.\n");
  let reference = 0;
  for (const customer of all) {
    const out = `shadow/production/${customer.name}`;
    const despatchFlow = await flowFor(folder, "csv-to-desadv", customer);
    const invoiceFlow = await flowFor(folder, "csv-to-invoic", customer);
    for (const path of [
      out,
      `shadow/production/erp-${customer.name}`,
      `inbound/${customer.name}`,
    ]) {
      await mkdir(join(folder, path), { recursive: true });
    }
    for (const { date, ...day } of days) {
      const of = `${customer.name}/${date}`;
      await mkdir(join(folder, `theirs/${of}`), { recursive: true });
      await mkdir(join(folder, `theirs/erp-${of}`), { recursive: true });
      const mine = (order: { customer: Customer }) => order.customer === customer;
      for (const order of day.orders.filter(mine)) {
        const received = `inbound/${customer.name}/done/${order.number}.edi`;
        const bytes = Buffer.from(ordersInterchange(order), "latin1");
        await write(received, bytes);
        const file = `shadow/production/erp-${customer.name}/orders-${order.number}.csv`;
        await convert(received, join(FLOWS, "orders-to-csv/flow.yaml"), file, date);
        await write(`theirs/erp-${of}/${reference}.csv`, orderFile(order, mistakes));
        const answer = acknowledge(bytes, {
          reference: `ACK${++reference}`,
          now: new Date(`${date}T10:00Z`),
          validate: { registries: rehearsal.views },
        }).interchanges[0]?.contrl;
        if (!answer) throw new Error(`${order.number} is not answered`);
        await write(`${out}/contrl-${order.number}.edi`, answer, date);
        await write(`theirs/${of}/${reference}.edi`, acknowledgement(order, date, reference));
      }
      const despatches = day.despatches.filter(({ order }) => mine(order));
      const invoices = day.invoices.filter(({ despatch }) => mine(despatch.order));
      if (despatches.length === 0) continue;
      const exported = `erp/${of}`;
      await write(`${exported}/despatch.csv`, despatchesFile(despatches));
      const number = String(++reference);
      await convert(
        `${exported}/despatch.csv`,
        despatchFlow,
        `${out}/${date}-desadv.edi`,
        date,
        number,
      );
      for (const invoice of invoices) {
        const source = `${exported}/${invoice.number}.csv`;
        await write(source, invoiceFile(invoice));
        await convert(
          source,
          invoiceFlow,
          `${out}/${invoice.number}.edi`,
          date,
          String(++reference),
        );
      }
      await write(
        `theirs/${of}/d${reference}.edi`,
        despatchInterchange(despatches, date, ++reference),
      );
      const sent = invoiceInterchange(invoices, date, ++reference, mistakes);
      await write(`theirs/${of}/i${reference}.edi`, sent);
    }
  }
  return { days, mistakes };
}
