import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, SERVICE, timeFor } from "./server.ts";

const server = createServer();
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

describe("the time of a document", () => {
  it("is that of the settings for each MiB, for one at least, and never longer than the caller waits", () => {
    const mib = 1024 * 1024;
    expect([0, 1000, mib].map((bytes) => timeFor(bytes, 1000))).toEqual([1000, 1000, 1000]);
    expect(timeFor(2.5 * mib, 1000)).toBe(2500);
    expect(timeFor(8 * mib, 1000)).toBe(8000);
    expect(timeFor(8 * mib, 10_000)).toBe(25_000);
  });
});

describe("translator", () => {
  it("is named translator", () => {
    expect(SERVICE).toBe("translator");
  });

  it("answers /healthz with its own name", async () => {
    const response = await fetch(`${base}/healthz`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok", service: "translator" });
  });
});
