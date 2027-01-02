import { addDays, isWorkingDay } from "../pilot-days.ts";

/*
 * The business of the rehearsal of the pilot: fictitious customers of a fictitious supplier, what
 * they order, what it despatches and invoices. Every GLN, GTIN and SSCC is of the GS1 prefix 952,
 * which is for examples. The same seed gives the same business.
 */

export interface Customer {
  /** A word for the folders and the flows: retail-1. */
  readonly name: string;
  readonly gln: string;
  readonly shipTo: string;
}

interface Product {
  readonly gtin: string;
  readonly code: string;
  readonly name: string;
  /** In cents. */
  readonly price: number;
  /** VAT, in thousandths: 55 is 5.5 %. */
  readonly rate: number;
}

export interface Line {
  readonly number: number;
  readonly product: Product;
  readonly quantity: number;
  /** In cents. */
  readonly amount: number;
}

export interface Order {
  readonly number: string;
  readonly customer: Customer;
  readonly date: string;
  readonly delivery: string;
  readonly lines: readonly Line[];
  /** The reference of the interchange the customer sends it in. */
  readonly interchange: string;
}

export interface Despatch {
  readonly number: string;
  readonly date: string;
  readonly delivery: string;
  readonly sscc: string;
  readonly order: Order;
}

export interface Invoice {
  readonly number: string;
  readonly date: string;
  readonly due: string;
  readonly despatch: Despatch;
  /** In cents: the lines, by rate the base and the tax, and the totals. */
  readonly taxes: readonly { readonly rate: number; readonly base: number; readonly tax: number }[];
  readonly net: number;
  readonly tax: number;
  readonly gross: number;
}

export interface BusinessDay {
  readonly date: string;
  readonly orders: readonly Order[];
  readonly despatches: readonly Despatch[];
  readonly invoices: readonly Invoice[];
}

/** With its GS1 check digit. */
export function withCheckDigit(digits: string): string {
  let sum = 0;
  for (const [i, digit] of [...digits].reverse().entries()) {
    sum += Number(digit) * (i % 2 === 0 ? 3 : 1);
  }
  return `${digits}${(10 - (sum % 10)) % 10}`;
}
const pad = (number: number, length: number) => String(number).padStart(length, "0");

export const SUPPLIER = { gln: "9520000000035", vat: "FR00000000000" } as const;

const PRODUCTS: readonly Product[] = (
  [
    ["SAMPLE BISCUITS 200G", 100, 55],
    ["SAMPLE JUICE 1L", 250, 55],
    ["SAMPLE COFFEE 250G", 1200, 200],
    ["SAMPLE TEA 100G", 435, 55],
    ["SAMPLE SOAP 4X100G", 389, 200],
    ["SAMPLE RICE 1KG", 215, 55],
  ] as const
).map(([name, price, rate], i) => ({
  gtin: withCheckDigit(`95200000100${i + 1}`.padEnd(12, "0")),
  code: `SUP-${pad(i + 1, 3)}`,
  name,
  price,
  rate,
}));

export const customers = (count: number): Customer[] =>
  Array.from({ length: count }, (_, i) => ({
    name: `retail-${i + 1}`,
    gln: withCheckDigit(`95200001${pad(i + 1, 3)}1`),
    shipTo: withCheckDigit(`95200001${pad(i + 1, 3)}2`),
  }));

/** Numbers from 0 to 1, always the same for a seed (mulberry32). */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The business of `days` days from `start`: each working day, each customer orders `orders` times;
 * an order is despatched whole the next working day, and invoiced the same day.
 */
export function business(options: {
  readonly start: string;
  readonly days: number;
  readonly customers: readonly Customer[];
  readonly orders: number;
  readonly seed?: number;
}): BusinessDay[] {
  const next = random(options.seed ?? 1);
  const between = (low: number, high: number) => low + Math.floor(next() * (high - low + 1));
  let count = 0;
  let waiting: Order[] = [];
  const result: BusinessDay[] = [];
  for (let i = 0; i < options.days; i++) {
    const date = addDays(options.start, i);
    if (!isWorkingDay(date)) {
      result.push({ date, orders: [], despatches: [], invoices: [] });
      continue;
    }
    const despatches = waiting.map((order, n): Despatch => {
      const number = Number(order.number.slice(3)) * 1000 + n;
      return {
        number: `DES-${order.number.slice(3)}`,
        date,
        delivery: addDays(date, 1),
        sscc: withCheckDigit(`3952${pad(number, 13)}`),
        order,
      };
    });
    const invoices = despatches.map((despatch): Invoice => {
      const { lines, number } = despatch.order;
      const bases = new Map<number, number>();
      for (const { product, amount } of lines) {
        bases.set(product.rate, (bases.get(product.rate) ?? 0) + amount);
      }
      const taxes = [...bases]
        .sort(([a], [b]) => a - b)
        .map(([rate, base]) => ({ rate, base, tax: Math.round((base * rate) / 1000) }));
      const net = lines.reduce((sum, { amount }) => sum + amount, 0);
      const tax = taxes.reduce((sum, { tax }) => sum + tax, 0);
      return {
        number: `INV-${number.slice(3)}`,
        date,
        due: addDays(date, 30),
        despatch,
        taxes,
        net,
        tax,
        gross: net + tax,
      };
    });
    const orders = options.customers.flatMap((customer) =>
      Array.from({ length: options.orders }, (): Order => {
        count++;
        const first = between(0, PRODUCTS.length - 1);
        const lines = Array.from({ length: between(1, 4) }, (_, n): Line => {
          const product = PRODUCTS[(first + n) % PRODUCTS.length] as Product;
          const quantity = between(1, 40) * 6;
          return { number: n + 1, product, quantity, amount: quantity * product.price };
        });
        const delivery = addDays(date, 7);
        const interchange = `IC${pad(count, 6)}`;
        return { number: `PO-${pad(count, 5)}`, customer, date, delivery, lines, interchange };
      }),
    );
    waiting = orders;
    result.push({ date, orders, despatches, invoices });
  }
  return result;
}

const compact = (day: string) => day.replaceAll("-", "");

/** An order as its customer sends it: an ORDERS D.96A in an interchange that asks for a CONTRL. */
export function ordersInterchange(order: Order): string {
  const { customer, lines } = order;
  const body = [
    "UNH+1+ORDERS:D:96A:UN:LBR001",
    `BGM+220+${order.number}+9`,
    `DTM+137:${compact(order.date)}:102`,
    `DTM+2:${compact(order.delivery)}:102`,
    `NAD+BY+${customer.gln}::9++SAMPLE RETAIL SA+1 RUE FICTIVE+EXEMPLEVILLE++00000+FR`,
    `NAD+SU+${SUPPLIER.gln}::9++SAMPLE SUPPLIER SARL+1 RUE FICTIVE+EXEMPLEVILLE++00000+FR`,
    `NAD+DP+${customer.shipTo}::9++SAMPLE DEPOT NORD+1 RUE FICTIVE+EXEMPLEVILLE++00000+FR`,
    "CUX+2:EUR:9",
    ...lines.flatMap(({ number, product, quantity }) => [
      `LIN+${number}++${product.gtin}:EN`,
      `PIA+1+${product.code}:SA`,
      `IMD+F++:::${product.name}`,
      `QTY+21:${quantity}:PCE`,
      `PRI+AAA:${(product.price / 100).toFixed(2)}`,
    ]),
    "UNS+S",
    `CNT+2:${lines.length}`,
  ];
  const at = `${compact(order.date).slice(2)}:0830`;
  return [
    "UNA:+.? ",
    `UNB+UNOA:3+${customer.gln}:14+${SUPPLIER.gln}:14+${at}+${order.interchange}++++1`,
    ...body,
    `UNT+${body.length + 1}+1`,
    `UNZ+1+${order.interchange}`,
  ]
    .map((segment) => `${segment}'\n`)
    .join("");
}
