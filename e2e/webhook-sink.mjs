// Receives the webhooks of the end-to-end test (service webhook-sink of e2e/compose.e2e.yaml) and
// writes each request to the folder given as argument, as <n>.json: method, path, headers and the
// body in base64, for e2e/mail.sh to check the signature. Answers 204. Fictitious data only.
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const folder = process.argv[2] ?? "/out";
let received = 0;

createServer((request, response) => {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => {
    received += 1;
    const record = {
      method: request.method,
      path: request.url,
      headers: request.headers,
      body: Buffer.concat(chunks).toString("base64"),
    };
    writeFileSync(join(folder, `${received}.json`), JSON.stringify(record));
    response.writeHead(204).end();
  });
}).listen(8080, "0.0.0.0");
