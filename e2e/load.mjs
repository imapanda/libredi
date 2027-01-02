// The partners and the ERP of the load test (e2e/load.sh), on the folders of the run: sends files
// at a steady rate with a burst every minute, takes each file that arrives at once, answers every
// despatch with a CONTRL, and counts. Fictitious data only.
//
//   node e2e/load.mjs --work <folder of the run> --config <json> --result <json>
//
// The configuration: seconds, rate (files a second), burst (files a second, for burstSeconds every
// burstEvery seconds), tag (starts every number, so that runs do not meet), lines (the sizes of the
// orders, in lines, taken in turn), large ([{ at, bytes, descriptions }]: a file of that size, at
// that second, of orders with that many descriptions a line), partners ([{ name, gln, out, in,
// orders, despatch }], folders under the folder of the run).
// Half of the files are orders of the partners, half are despatches of the ERP.
//
// The result: what was sent and what arrived, number by number, with the time of each; the script
// compares them and reads the steps in between from the database.
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { acknowledge } from "../packages/edifact/src/index.ts";
import { corpusRegistries } from "../packages/edifact/src/testing/corpus-registry.ts";
import { orderOf, ordersOfSize } from "./orders.mjs";

const { values } = parseArgs({
  options: {
    work: { type: "string" },
    config: { type: "string" },
    result: { type: "string" },
  },
});
const { work } = values;
const config = JSON.parse(values.config);
const root = join(import.meta.dirname, "..");
const despatchCsv = readFileSync(
  join(root, "examples/flows/csv-to-desadv/fixtures/des-0001.csv"),
  "utf8",
);

const sent = new Map(); // number -> { at, kind, partner, burst, file }
const arrived = []; // { number, at, where }
const contrls = []; // { reference, action, at, partner }
const references = new Map(config.partners.map((p) => [p.name, []]));
const taken = join(work, "load", "taken");
mkdirSync(taken, { recursive: true });

/** One rename into a polled folder, so that no file is read half-written. */
function drop(folder, name, content) {
  const part = join(work, folder, `.${name}.part`);
  writeFileSync(part, content, "latin1");
  chmodSync(part, 0o666);
  renameSync(part, join(work, folder, name));
}

const pad = (n, width) => String(n).padStart(width, "0");
let order = 0;
let despatch = 0;
function send(i, burst) {
  const partner = config.partners[Math.floor(i / 2) % config.partners.length];
  if (i % 2 === 0) {
    order += 1;
    const number = `PO-L${config.tag}-${pad(order, 6)}`;
    const file = `load-${config.tag}-order-${pad(order, 6)}.edi`;
    const reference = `L${config.tag}${pad(order, 6)}`;
    const lines = config.lines[order % config.lines.length];
    drop(
      partner.out,
      file,
      orderOf({
        sender: partner.gln,
        reference,
        number,
        lines,
        acknowledge: true,
      }),
    );
    sent.set(number, {
      at: Date.now(),
      kind: "order",
      partner: partner.name,
      burst,
      file,
      reference,
    });
  } else {
    despatch += 1;
    const number = `DES-L${config.tag}-${pad(despatch, 6)}`;
    const file = `load-${config.tag}-despatch-${pad(despatch, 6)}.csv`;
    drop(
      partner.despatch,
      file,
      despatchCsv.replaceAll("9520000000011", partner.gln).replaceAll("DES-0001", number),
    );
    sent.set(number, { at: Date.now(), kind: "despatch", partner: partner.name, burst, file });
  }
}

/** Takes what arrived, as the partners' and the ERP's systems do, and answers the despatches. */
let answers = 0;
let files = 0;
function take() {
  for (const partner of config.partners) {
    for (const [folder, erp] of [
      [partner.orders, true],
      [partner.in, false],
    ]) {
      for (const name of readdirSync(join(work, folder))) {
        if (name.startsWith(".") || !/\.(edi|csv)$/.test(name)) continue;
        files += 1;
        const path = join(taken, `${files}-${name}`);
        renameSync(join(work, folder, name), path);
        const at = Date.now();
        const text = readFileSync(path, "latin1");
        if (erp) {
          for (const line of text.split("\n")) {
            const cells = line.split(";");
            if (/H$/.test(cells[0])) arrived.push({ number: cells[3], at, where: partner.name });
          }
          continue;
        }
        const reference = /^UNB\+[^+]*\+[^+]*\+[^+]*\+[^+]*\+([^+']*)/m.exec(text)?.[1];
        references.get(partner.name).push(reference);
        const uci = /^UCI\+([^+]*)\+[^+]*\+[^+]*\+(\d+)/m.exec(text);
        if (uci !== null) {
          contrls.push({ reference: uci[1], action: uci[2], at, partner: partner.name });
          continue;
        }
        const number = /^BGM\+351\+([^+']*)/m.exec(text)?.[1];
        arrived.push({ number, at, where: partner.name });
        answers += 1;
        const own = `K${config.tag}${pad(answers, 6)}`;
        const answer = acknowledge(Buffer.from(text, "latin1"), {
          reference: own,
          always: true,
          validate: { registries: corpusRegistries },
        }).interchanges[0];
        drop(partner.out, `contrl-${own}.edi`, Buffer.from(answer.contrl).toString("latin1"));
      }
    }
  }
}

const started = Date.now();
const elapsed = () => (Date.now() - started) / 1000;
const large = [...(config.large ?? [])].sort((a, b) => a.at - b.at);
const inBurst = (t) => t % config.burstEvery >= config.burstEvery - config.burstSeconds;

/** Files due since the start, at that second: the steady rate, and the bursts on top. */
function due(t) {
  const whole = Math.floor(t / config.burstEvery);
  const into = Math.max(0, (t % config.burstEvery) - (config.burstEvery - config.burstSeconds));
  return Math.floor(t * config.rate + (whole * config.burstSeconds + into) * config.burst);
}

let count = 0;
while (elapsed() < config.seconds) {
  const t = elapsed();
  while (large.length > 0 && large[0].at <= t) {
    const { bytes, descriptions } = large.shift();
    const partner = config.partners[large.length % config.partners.length];
    order += 1;
    const number = `PO-L${config.tag}-${pad(order, 6)}`;
    const file = `load-${config.tag}-large-${pad(order, 6)}.edi`;
    const made = ordersOfSize({
      sender: partner.gln,
      reference: `L${config.tag}${pad(order, 6)}`,
      number,
      lines: 90,
      descriptions,
      bytes,
    });
    drop(partner.out, file, made.text);
    for (let n = 1; n <= made.count; n++) {
      sent.set(`${number}-${pad(n, 5)}`, {
        at: Date.now(),
        kind: "large",
        partner: partner.name,
        burst: false,
        file,
        bytes,
      });
    }
  }
  for (const until = due(t); count < until; count++) send(count, inBurst(t));
  take();
  await sleep(50);
}
// Then until everything sent arrived, or nothing does for two minutes.
let last = Date.now();
let seen = arrived.length;
const answered = () =>
  contrls.length >= [...sent.values()].filter((s) => s.kind === "order").length;
while ((arrived.length < sent.size || !answered()) && Date.now() - last < 120_000) {
  take();
  if (arrived.length + contrls.length > seen) {
    seen = arrived.length + contrls.length;
    last = Date.now();
  }
  await sleep(50);
}
// A little longer, for a file that would come twice.
for (const end = Date.now() + 10_000; Date.now() < end; ) {
  take();
  await sleep(50);
}

const times = new Map();
for (const { number } of arrived) times.set(number, (times.get(number) ?? 0) + 1);
const wrong = {
  missing: [...sent.keys()].filter((n) => !times.has(n)),
  twice: [...times].filter(([, n]) => n > 1).map(([n]) => n),
  unknown: [...times.keys()].filter((n) => !sent.has(n)),
  // One CONTRL for each order, accepting it; every control reference used once for its partner.
  contrls: [...ordersByReference()].filter(([, n]) => n !== 1).map(([reference]) => reference),
  references: [...references].flatMap(([name, list]) =>
    list.filter((reference, i) => list.indexOf(reference) !== i).map((r) => `${name} ${r}`),
  ),
};
/** How many CONTRL accepted each order that asked for one. */
function ordersByReference() {
  const counted = new Map(
    [...sent.values()].filter((s) => s.kind === "order").map((s) => [s.reference, 0]),
  );
  for (const { reference, action } of contrls) {
    counted.set(reference, (counted.get(reference) ?? 0) + (action === "7" ? 1 : 100));
  }
  return counted;
}
writeFileSync(
  values.result,
  JSON.stringify({
    messages: order + despatch + answers,
    wrong,
    sent: [...sent].map(([number, s]) => ({ number, ...s })),
    arrived,
  }),
);
process.stdout.write(
  `${order + despatch} files sent (${sent.size} documents) and ${answers} CONTRL; ` +
    `${arrived.length} documents and ${contrls.length} CONTRL arrived; ` +
    `${wrong.missing.length} missing, ${wrong.twice.length} twice, ${wrong.unknown.length} unknown, ` +
    `${wrong.contrls.length} CONTRL not as expected, ${wrong.references.length} references used twice\n`,
);
process.exit(Object.values(wrong).every((list) => list.length === 0) ? 0 : 1);
