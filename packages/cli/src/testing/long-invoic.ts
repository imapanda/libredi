/*
 * An INVOIC of as many lines as asked, for the flow `invoic-to-einvoice`: a file of thousands of
 * lines is not worth committing. Every amount is exact, so that the totals are known in advance: a
 * line is ten items at 1.20, half of the lines at 20 % and the others at 5.5 %.
 */

const LINE = 1200;

const euros = (cents: number) =>
  `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;

/** What the invoice of `lines` lines adds up to, as an amount is written. */
export function longInvoicTotals(lines: number) {
  const reduced = Math.floor(lines / 2) * LINE;
  const standard = lines * LINE - reduced;
  const tax = { standard: standard / 5, reduced: Math.round((reduced * 55) / 1000) };
  return {
    net: euros(standard + reduced),
    tax: euros(tax.standard + tax.reduced),
    gross: euros(standard + reduced + tax.standard + tax.reduced),
    standard: { base: euros(standard), tax: euros(tax.standard) },
    reduced: { base: euros(reduced), tax: euros(tax.reduced) },
  };
}

export function longInvoic(lines: number): string {
  const totals = longInvoicTotals(lines);
  const tax = (rate: string) => `TAX+7+VAT+++:::${rate}+S`;
  const segments = [
    "BGM+380+INV-2030-0399+9",
    "DTM+137:20301025:102",
    "DTM+35:20301022:102",
    "DTM+13:20301124:102",
    "RFF+ON:PO-0100",
    "NAD+SU+9520000000035::9",
    "RFF+VA:FR00000000001",
    "NAD+BY+9520000000011::9",
    "NAD+DP+9520000000028::9",
    "CUX+2:EUR:4",
  ];
  for (let i = 1; i <= lines; i++) {
    segments.push(
      `LIN+${i}`,
      `PIA+1+SUP-${i}:SA`,
      `IMD+F++:::SAMPLE ITEM ${i}`,
      "QTY+47:10:PCE",
      `MOA+203:${euros(LINE)}`,
      "PRI+AAA:1.20",
      tax(i % 2 === 1 ? "20" : "5.5"),
    );
  }
  segments.push(
    "UNS+S",
    `CNT+2:${lines}`,
    `MOA+79:${totals.net}`,
    `MOA+176:${totals.tax}`,
    `MOA+77:${totals.gross}`,
    `MOA+9:${totals.gross}`,
  );
  for (const [rate, { base, tax: amount }] of [
    ["20", totals.standard],
    ["5.5", totals.reduced],
  ] as const) {
    if (base !== "0.00") segments.push(tax(rate), `MOA+125:${base}`, `MOA+124:${amount}`);
  }
  const message = ["UNH+1+INVOIC:D:96A:UN:EAN008", ...segments, `UNT+${segments.length + 2}+1`];
  return [
    "UNA:+.? ",
    "UNB+UNOA:3+9520000000035:14+9520000000011:14+301025:1000+IC000399",
    ...message,
    "UNZ+1+IC000399",
  ]
    .map((segment) => `${segment}'\n`)
    .join("");
}
