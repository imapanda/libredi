import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { alertEvent } from "./event.ts";
import { message, NOW, SECRET, settings } from "./fixtures.ts";
import { findIncidents } from "./incidents.ts";
import { DeliveryError, postWebhook, signature, verifySignature } from "./webhook.ts";

const [incident] = findIncidents([message()], settings, NOW);
const event = alertEvent(incident as NonNullable<typeof incident>, settings);

interface Received {
  readonly headers: IncomingMessage["headers"];
  readonly body: string;
}

let server: Server;
let base: string;
let answer = 204;
const received: Received[] = [];

beforeAll(async () => {
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      received.push({ headers: request.headers, body: Buffer.concat(chunks).toString("utf8") });
      if (request.url === "/slow") return; // never answers
      if (request.url === "/moved") {
        response.writeHead(307, { location: "/elsewhere" }).end();
        return;
      }
      response.writeHead(answer).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

describe("the webhook", () => {
  it("posts the event as JSON, signed so that the receiver can check it", async () => {
    received.length = 0;
    await postWebhook({ url: `${base}/hook`, secret: SECRET }, event, { now: () => NOW });
    const [request] = received;
    expect(request?.headers["content-type"]).toBe("application/json");
    expect(request?.headers["libredi-event-id"]).toBe(event.id);
    expect(JSON.parse(request?.body ?? "")).toEqual(event);
    const header = String(request?.headers["libredi-signature"]);
    expect(verifySignature(SECRET, request?.body ?? "", header, NOW)).toBe(true);
    expect(verifySignature(`${SECRET}x`, request?.body ?? "", header, NOW)).toBe(false);
    expect(verifySignature(SECRET, `${request?.body} `, header, NOW)).toBe(false);
    // A recorded request is refused once its time is too old.
    expect(
      verifySignature(SECRET, request?.body ?? "", header, new Date(NOW.getTime() + 301_000)),
    ).toBe(false);
  });

  it("refuses a signature that is not of the expected form", () => {
    for (const header of ["", "v1=abc", `t=1,v1=${"0".repeat(63)}`, `t=x,v1=${"0".repeat(64)}`]) {
      expect(verifySignature(SECRET, "{}", header, NOW)).toBe(false);
    }
    expect(signature(SECRET, "{}", NOW)).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
  });

  it("fails when the receiver does not take it, so the alert is tried again", async () => {
    answer = 503;
    await expect(postWebhook({ url: `${base}/hook`, secret: SECRET }, event)).rejects.toThrow(
      new DeliveryError("The webhook answered 503"),
    );
    answer = 204;
  });

  it("does not follow a redirect", async () => {
    received.length = 0;
    await expect(postWebhook({ url: `${base}/moved`, secret: SECRET }, event)).rejects.toThrow(
      "The webhook answered 307",
    );
    expect(received.map((request) => request.headers.host)).toHaveLength(1);
  });

  it("gives up on a receiver that does not answer", async () => {
    await expect(
      postWebhook({ url: `${base}/slow`, secret: SECRET }, event, { timeoutMs: 200 }),
    ).rejects.toThrow(DeliveryError);
  });

  it("fails clearly when the receiver cannot be reached", async () => {
    await expect(
      postWebhook({ url: "http://127.0.0.1:1/hook", secret: SECRET }, event),
    ).rejects.toThrow("The webhook could not be reached");
  });
});
