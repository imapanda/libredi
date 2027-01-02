// Fictitious orders of any number and size, for the end-to-end scenarios (e2e/edi.mjs) and the load
// (e2e/load.mjs). They follow the test registries (packages/edifact/src/testing): 99 lines an
// order at most, 9 descriptions a line, of 1 to 35 characters.

const [shortest, longest] = [5, 35];

/**
 * One ORDERS message: its reference in the interchange, its number, its lines, and the descriptions
 * of each (1 to 9), of which the reference flow reads the first. 90 lines of 9 make about 42 KB.
 */
function message({ sender, n, number, lines, descriptions = 1, extra = 0 }) {
  let left = extra;
  const parts = [
    `UNH+${n}+ORDERS:D:96A:UN:LBR001'`,
    `BGM+220+${number}+9'`,
    "DTM+137:20301015:102'",
    "DTM+2:20301022:102'",
    `NAD+BY+${sender}::9'`,
    "NAD+SU+9520000000035::9'",
    "NAD+DP+9520000000028::9'",
    "CUX+2:EUR:9'",
  ];
  for (let line = 1; line <= lines; line++) {
    const more = Math.min(left, longest - shortest);
    left -= more;
    parts.push(
      `LIN+${line}++9520000010010:EN'`,
      "PIA+1+SUP-001:SA'",
      `IMD+F++:::${"X".repeat(shortest + more)}'`,
      ...Array.from({ length: descriptions - 1 }, () => `IMD+C++:::${"Y".repeat(longest)}'`),
      "QTY+21:12:PCE'",
      "PRI+AAA:1.00'",
    );
  }
  parts.push("UNS+S'", `CNT+2:${lines}'`);
  parts.push(`UNT+${parts.length + 1}+${n}'`);
  return `${parts.join("\n")}\n`;
}

const head = (sender, reference, acknowledge) =>
  `UNA:+.? '\nUNB+UNOA:3+${sender}:14+9520000000035:14+301015:0830+${reference}${acknowledge ? "++++1" : ""}'\n`;
const tail = (count, reference) => `UNZ+${count}+${reference}'\n`;

/** An interchange of one order of that many lines; `acknowledge` asks for a CONTRL. */
export function orderOf({ sender, reference, number, lines, acknowledge = false }) {
  return (
    head(sender, reference, acknowledge) +
    message({ sender, n: 1, number, lines }) +
    tail(1, reference)
  );
}

/**
 * One interchange of exactly `bytes` bytes: as many orders of `lines` lines as fit, numbered
 * `<number>-00001` and on, then the descriptions of the lines lengthened by what is missing.
 */
export function ordersOfSize({ sender, reference, number, lines, descriptions = 1, bytes }) {
  const made = (n, extra) =>
    message({
      sender,
      n,
      number: `${number}-${String(n).padStart(5, "0")}`,
      lines,
      descriptions,
      extra,
    });
  const start = head(sender, reference, false);
  const messages = [];
  let size = start.length;
  for (let n = 1; ; n++) {
    const next = made(n, 0);
    if (size + next.length + tail(n, reference).length > bytes) break;
    messages.push(next);
    size += next.length;
  }
  const count = messages.length;
  const perOrder = lines * (longest - shortest);
  let missing = bytes - size - tail(count, reference).length;
  if (count === 0 || missing > count * perOrder) {
    throw new Error(`cannot make ${bytes} bytes of orders of ${lines} lines`);
  }
  for (let n = 1; missing > 0; n++) {
    const extra = Math.min(missing, perOrder);
    messages[n - 1] = made(n, extra);
    missing -= extra;
  }
  return { text: start + messages.join("") + tail(count, reference), count, lines: count * lines };
}
