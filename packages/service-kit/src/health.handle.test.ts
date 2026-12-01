import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHealthServer } from "./health.ts";

// The routes a service adds with `handle`: asked for every path but /healthz.
const asked: string[] = [];
const server = createHealthServer({
  service: "demo",
  handle: async (request, response) => {
    const path = (request.url ?? "").split("?", 1)[0] ?? "";
    asked.push(path);
    if (path === "/hello") {
      await Promise.resolve();
      response.writeHead(200, { "content-type": "text/plain" }).end("hello");
      return true;
    }
    if (path === "/boom") {
      throw new Error("a bug");
    }
    if (path === "/half") {
      response.writeHead(200, { "content-type": "text/plain" });
      response.write("a part");
      throw new Error("a bug after the start of the answer");
    }
    return false;
  },
});
let base = "";

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
});

describe("createHealthServer with handle", () => {
  it("lets the service answer its own routes", async () => {
    const response = await fetch(`${base}/hello?x=1`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("hello");
  });

  it("does not ask the service for /healthz, which stays the health route", async () => {
    asked.length = 0;
    const response = await fetch(`${base}/healthz`);
    expect(await response.json()).toEqual({ status: "ok", service: "demo" });
    expect(asked).toEqual([]);
  });

  it("answers 404 for a path the service does not know", async () => {
    const response = await fetch(`${base}/missing`);
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toMatch(/^application\/problem\+json/);
  });

  it("answers a problem 500 when the service throws before it has answered", async () => {
    const response = await fetch(`${base}/boom`);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      type: "about:blank",
      title: "Internal Server Error",
      status: 500,
    });
  });

  it("cuts the connection when the service throws in the middle of an answer", async () => {
    await expect(fetch(`${base}/half`).then((response) => response.text())).rejects.toThrow();
  });
});
