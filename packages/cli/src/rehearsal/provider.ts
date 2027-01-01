import type { Despatch, Invoice, Order } from "./business.ts";
import { SUPPLIER } from "./business.ts";

/*
 * The EDI provider of the rehearsal: a second implementation of the same exchanges, written from
 * the business documents and sharing nothing with Libredi's. It writes as another tool does: its own
 * service characters, references and times, all the messages of a day in one interchange, commas and
 * zeros in its numbers, separators at the end of its segments, its references in another order, the
 * hour in the date of its invoices, and its ERP files without a byte order mark.
 */

/** What the provider gets wrong: the differences that the pilot must find. */
export interface Mistakes {
  /** An invoice whose tax it rounds its own way: one cent more in the total of the taxes. */
  readonly invoice?: string;
  /** An order whose first quantity it cuts to its first digits. */
  readonly order?: string;
}

const compact = (day: string) => day.replaceAll("-", "");
const euros = (cents: number, decimals: number) =>
  (cents / 100).toFixed(decimals).replace(".", ",");

/** An interchange in the provider's way: no line break, a decimal comma. */
function interchange(
  characters: "UNOA" | "UNOC",
  recipient: string,
  day: string,
  reference: number,
  messages: readonly (readonly string[])[],
): string {
  const number = String(77_000_000 + reference);
  const segments = [
    `UNB+${characters}:3+${SUPPLIER.gln}:14+${recipient}:14+${compact(day).slice(2)}:1917+${number}`,
    ...messages.flatMap(([type = "", ...body], i) => [
      `UNH+${number}${i + 1}+${type}`,
      ...body,
      `UNT+${body.length + 2}+${number}${i + 1}`,
    ]),
    `UNZ+${messages.length}+${number}`,
  ];
  return `UNA:+,? '${segments.map((segment) => `${segment}'`).join("")}`;
}

/** The order file of the ERP, as the provider writes it. */
export function orderFile(order: Order, mistakes: Mistakes): string {
  const { customer } = order;
  const header = [
    "H;order;1",
    order.number,
    order.date,
    order.delivery,
    "EUR",
    customer.gln,
    "SAMPLE RETAIL SA",
    SUPPLIER.gln,
    customer.shipTo,
  ];
  const lines = order.lines.map(({ number, product, quantity }, i) => {
    const wrong = i === 0 && order.number === mistakes.order;
    const written = wrong ? String(quantity).slice(0, -1) || "0" : `${quantity}.0`;
    const price = (product.price / 100).toFixed(4);
    return ["L", number, product.gtin, product.code, product.name, written, "PCE", price].join(";");
  });
  return `${[header.join(";"), ...lines].join("\n")}\n`;
}

/** The despatch advices of a day for a customer. */
export function despatchInterchange(
  despatches: readonly Despatch[],
  day: string,
  reference: number,
): string {
  const [first] = despatches as [Despatch];
  return interchange(
    "UNOC",
    first.order.customer.gln,
    day,
    reference,
    despatches.map(({ number, date, delivery, sscc, order }) => [
      "DESADV:D:96A:UN:EAN007",
      `BGM+351+${number}+9`,
      `DTM+137:${compact(date)}1917:203`,
      `DTM+124:${compact(date)}:102`,
      `DTM+132:${compact(delivery)}:102`,
      `RFF+ON:${order.number}`,
      `NAD+SU+${SUPPLIER.gln}::9+++`,
      `NAD+BY+${order.customer.gln}::9`,
      `NAD+DP+${order.customer.shipTo}::9`,
      "CPS+1",
      "PAC+1++PX::",
      "PCI+30",
      `GIN+BJ+${sscc}`,
      ...order.lines.flatMap(({ number, product, quantity }) => [
        `LIN+${number}++${product.gtin}:EN::`,
        `QTY+12:${quantity},000:PCE`,
      ]),
      `CNT+2:${order.lines.length}`,
    ]),
  );
}

/** The invoices of a day for a customer. */
export function invoiceInterchange(
  invoices: readonly Invoice[],
  day: string,
  reference: number,
  mistakes: Mistakes,
): string {
  const [first] = invoices as [Invoice];
  return interchange(
    "UNOA",
    first.despatch.order.customer.gln,
    day,
    reference,
    invoices.map((invoice) => {
      const { despatch, taxes, net, gross } = invoice;
      const { order } = despatch;
      const tax = invoice.tax + (invoice.number === mistakes.invoice ? 1 : 0);
      const rateOf = (rate: number) => `TAX+7+VAT+++:::${euros(rate * 10, 2)}+S`;
      return [
        "INVOIC:D:96A:UN:EAN008",
        `BGM+380+${invoice.number}+9`,
        `DTM+137:${compact(invoice.date)}1917:203`,
        `DTM+35:${compact(despatch.delivery)}:102`,
        `DTM+13:${compact(invoice.due)}:102`,
        `RFF+AAK:${despatch.number}`,
        `RFF+ON:${order.number}`,
        `NAD+SU+${SUPPLIER.gln}::9`,
        `RFF+VA:${SUPPLIER.vat}`,
        `NAD+BY+${order.customer.gln}::9`,
        `NAD+DP+${order.customer.shipTo}::9`,
        "CUX+2:EUR:4",
        ...order.lines.flatMap(({ number, product, quantity, amount }) => [
          `LIN+${number}++${product.gtin}:EN`,
          `PIA+1+${product.code}:SA`,
          `QTY+47:${quantity},000:PCE`,
          `MOA+203:${euros(amount, 3)}`,
          `PRI+AAA:${euros(product.price, 4)}`,
          rateOf(product.rate),
        ]),
        "UNS+S",
        `CNT+2:${order.lines.length}`,
        `MOA+79:${euros(net, 2)}`,
        `MOA+176:${euros(tax, 2)}`,
        `MOA+77:${euros(gross, 2)}`,
        `MOA+9:${euros(gross, 2)}`,
        ...taxes.flatMap(({ rate, base, tax }) => [
          rateOf(rate),
          `MOA+125:${euros(base, 2)}`,
          `MOA+124:${euros(tax, 2)}`,
        ]),
      ];
    }),
  );
}

/** The CONTRL that accepts the interchange of an order. */
export function acknowledgement(order: Order, day: string, reference: number): string {
  const { customer, interchange: answered } = order;
  return interchange("UNOA", customer.gln, day, reference, [
    [
      "CONTRL:D:3:UN",
      `UCI+${answered}+${customer.gln}:14+${SUPPLIER.gln}:14+7`,
      "UCM+1+ORDERS:D:96A:UN+7",
    ],
  ]);
}
