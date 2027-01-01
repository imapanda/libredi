// Receives the webhooks of the end-to-end test (service webhook-sink of e2e/compose.e2e.yaml) and
// writes each request to the folder given as argument, as <n>.json: method, path, headers and the
// body in base64, for e2e/mail.sh to check the signature. Answers 204. Fictitious data only.
//
// It takes what one run sends, no more: a body of 1 MiB at most (413 past it), 20 requests (503
// past them), 10 s for a request; a request that fails is dropped without stopping the receiver.
import { renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const folder = process.argv[2] ?? "/out";
const maxBody = 1024 * 1024;
const maxRequests = 20;
let received = 0;

const server = createServer((request, response) => {
  request.on("error", () => response.destroy());
  if (received >= maxRequests) {
    response.writeHead(503, { connection: "close" }).end();
    request.resume();
    return;
  }
  const chunks = [];
  let size = 0;
  request.on("data", (chunk) => {
    size += chunk.length;
    if (size > maxBody) {
      response.writeHead(413, { connection: "close" }).end();
      request.destroy();
      return;
    }
    chunks.push(chunk);
  });
  request.on("end", () => {
    if (size > maxBody) return;
    received += 1;
    const record = {
      method: request.method,
      path: request.url,
      headers: request.headers,
      body: Buffer.concat(chunks).toString("base64"),
    };
    // Written whole, then renamed, so that the script never reads half a file.
    const file = join(folder, `${received}.json`);
    writeFileSync(`${file}.tmp`, JSON.stringify(record));
    renameSync(`${file}.tmp`, file);
    response.writeHead(204).end();
  });
});
server.requestTimeout = 10_000;
server.headersTimeout = 10_000;
server.on("clientError", (_error, socket) => socket.destroy());
server.listen(8080, "0.0.0.0");
