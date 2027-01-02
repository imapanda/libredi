// A large configuration, made and timed through the api (e2e/scale.sh): partners with an identifier
// each, two endpoints and the flows of their messages, all running the mappings of two flows that
// exist already. Then the time of what the console asks for when it opens a page, and how long the
// worker takes to run a flow that just changed. Fictitious data only.
//
//   node e2e/scale.mjs make --api <url> --partners 500 --flows 4 --inbound <flow> --outbound <flow>
//   node e2e/scale.mjs lists --api <url>
//   node e2e/scale.mjs endpoints --partners 500 --work <folder of the run> --connectors <json>
//     two folders a partner in the folder of the run, and their endpoints in the connectors' file:
//     one polled every 10 seconds, one delivered to.
//   node e2e/scale.mjs orders --partners 500 --work <folder of the run>
//     an order of each partner in its folder; then waits until each is in its ERP folder, once.
//
// The token is LIBREDI_API_TOKEN. Prints one line of Markdown for each figure.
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
import { orderOf } from "./orders.mjs";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    api: { type: "string" },
    partners: { type: "string", default: "500" },
    flows: { type: "string", default: "4" },
    inbound: { type: "string" },
    outbound: { type: "string" },
    work: { type: "string" },
    connectors: { type: "string" },
  },
});
const token = process.env.LIBREDI_API_TOKEN;
const say = (line) => process.stdout.write(`${line}\n`);

async function call(method, path, body) {
  const answer = await fetch(`${values.api}/${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await answer.text();
  if (!answer.ok) throw new Error(`${method} ${path}: ${answer.status} ${text.slice(0, 300)}`);
  return { body: text === "" ? undefined : JSON.parse(text), bytes: text.length };
}

/** A fictitious GLN of the 952 demonstration range, with its check digit. */
function gln(n) {
  const digits = `9521${String(n).padStart(8, "0")}`;
  const sum = [...digits].reduce((s, d, i) => s + Number(d) * (i % 2 === 0 ? 1 : 3), 0);
  return digits + String((10 - (sum % 10)) % 10);
}

// The messages a partner exchanges, by version: a flow is one message of a partner, so the flows
// of one partner differ by their version. One of them sends the ERP's files: an endpoint of the ERP
// is the source of one outbound flow only (409 SOURCE_TAKEN); the others receive.
const versions = ["D.96A", "D.97A", "D.01B", "D.10A", "D.13A", "D.16A", "D.18A", "D.20A"];

async function make() {
  const partners = Number(values.partners);
  const flows = Number(values.flows);
  const existing = (await call("GET", "environments/test/flows")).body.items;
  const model = (id) => existing.find((f) => f.id === id);
  const inbound = model(values.inbound);
  const outbound = model(values.outbound);
  const started = performance.now();
  const times = [];
  const timed = async (...args) => {
    const from = performance.now();
    const answer = await call(...args);
    times.push(performance.now() - from);
    return answer.body;
  };
  // Eight at a time, as an import script of an operator might.
  let next = 0;
  const one = async () => {
    for (let n = next++; n < partners; n = next++) {
      const name = `Scale Partner ${String(n).padStart(4, "0")}`;
      const partner = await timed("POST", "environments/test/partners", {
        name,
        identifiers: [{ scheme: "gln", qualifier: "14", value: gln(n) }],
      });
      const endpoint = (kind, suffix, partnerId) =>
        timed("POST", "environments/test/endpoints", {
          name: `scale-${n}-${suffix}`,
          kind,
          ...(partnerId === undefined ? {} : { partnerId }),
        });
      const theirs = await endpoint("sftp-remote", "partner", partner.id);
      const ours = await endpoint("local-folder", "erp");
      for (let f = 0; f < flows; f++) {
        const from = f === 1 ? outbound : inbound;
        const version = versions[f < 2 ? 0 : f - 1];
        await timed("POST", "environments/test/flows", {
          partnerId: partner.id,
          name: `${name}, ${from.messageType} ${version}`,
          direction: from.direction,
          messageType: from.messageType,
          messageVersion: version,
          associationCode: from.associationCode,
          sourceEndpointId: from.direction === "inbound" ? theirs.id : ours.id,
          destinationEndpointId: from.direction === "inbound" ? ours.id : theirs.id,
          settings: from.settings,
          mappings: from.mappings,
        });
      }
    }
  };
  await Promise.all(Array.from({ length: 8 }, one));
  times.sort((a, b) => a - b);
  const at = (p) => times[Math.ceil(p * times.length) - 1].toFixed(0);
  say(
    `- ${partners} partners, ${partners * 2} endpoints and ${partners * flows} flows created through the api, 8 at a time, in ${((performance.now() - started) / 1000).toFixed(0)} s: ${at(0.5)} ms a request at the median, ${at(0.95)} ms at the 95th percentile`,
  );
}

/** What the console asks for when it opens a page, each 40 times, one after the other. */
async function lists() {
  say("| The console asks for | Items | Size | p50 | p95 |");
  say("| --- | ---: | ---: | ---: | ---: |");
  for (const [label, path] of [
    ["Partners", "environments/test/partners"],
    ["Endpoints", "environments/test/endpoints"],
    ["Flows", "environments/test/flows"],
    ["Mappings", "mappings"],
    ["Messages, a page", "messages?environment=test&limit=50"],
    ["Messages, counted", "messages/counts?environment=test"],
    ["Alerts", "environments/test/alerts"],
    ["Audit log, a page", "audit?limit=50"],
  ]) {
    const times = [];
    let answer;
    for (let i = 0; i < 40; i++) {
      const from = performance.now();
      answer = await call("GET", path);
      times.push(performance.now() - from);
    }
    times.sort((a, b) => a - b);
    say(
      `| ${label} | ${answer.body.items?.length ?? "-"} | ${(answer.bytes / 1024).toFixed(0)} KiB | ${times[19].toFixed(0)} ms | ${times[37].toFixed(0)} ms |`,
    );
  }
}

const folderOf = (n, side) => `erp/scale/${n}/${side}`;

function endpoints() {
  const config = JSON.parse(readFileSync(values.connectors, "utf8"));
  for (let n = 0; n < Number(values.partners); n++) {
    for (const side of ["partner", "erp"]) {
      const folder = join(values.work, folderOf(n, side));
      mkdirSync(folder, { recursive: true });
      chmodSync(folder, 0o777);
      config.endpoints.push({
        name: `scale-${n}-${side}`,
        kind: "folder",
        folder: { dir: `/srv/${folderOf(n, side)}` },
        ...(side === "partner" ? { poll: { interval: "10s" } } : {}),
      });
    }
    chmodSync(join(values.work, `erp/scale/${n}`), 0o777);
  }
  writeFileSync(values.connectors, JSON.stringify(config));
}

async function orders() {
  const partners = Number(values.partners);
  const started = Date.now();
  for (let n = 0; n < partners; n++) {
    const folder = join(values.work, folderOf(n, "partner"));
    const reference = `SC${String(n).padStart(6, "0")}`;
    writeFileSync(
      join(folder, ".order.part"),
      orderOf({ sender: gln(n), reference, number: `PO-${reference}`, lines: 3 }),
    );
    chmodSync(join(folder, ".order.part"), 0o666);
    renameSync(join(folder, ".order.part"), join(folder, `scale-${n}.edi`));
  }
  const received = () =>
    Array.from({ length: partners }, (_, n) =>
      readdirSync(join(values.work, folderOf(n, "erp"))).filter((name) => name.endsWith(".csv")),
    );
  let now = received();
  while (now.some((files) => files.length === 0) && Date.now() - started < 600_000) {
    await sleep(500);
    now = received();
  }
  const seconds = (Date.now() - started) / 1000;
  await sleep(15_000); // a poll more, for a file that would come twice
  const wrong = received().filter((files) => files.length !== 1).length;
  say(
    `- An order of each of the ${partners} partners, dropped at once in its own polled folder: in its own ERP folder ${seconds.toFixed(0)} s later (a folder is polled every 10 s); ${wrong} partners without exactly one file`,
  );
  process.exitCode = wrong === 0 ? 0 : 1;
}

const commands = { make, lists, endpoints, orders };
const command = commands[positionals[0]];
const needsApi = ["make", "lists"].includes(positionals[0]);
if (command === undefined || (needsApi && (values.api === undefined || token === undefined))) {
  process.stderr.write(
    "Usage: LIBREDI_API_TOKEN=... node e2e/scale.mjs make|lists|endpoints|orders ...\n",
  );
  process.exit(2);
}
await command();
