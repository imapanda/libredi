// @vitest-environment node

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createStaticServer, loadFiles, SECURITY_HEADERS } from "./static.ts";

const files = new Map([
  ["/index.html", { body: Buffer.from('<div id="root"></div>'), type: "text/html; charset=utf-8" }],
  [
    "/assets/index-abc.js",
    { body: Buffer.from("console.log(1)"), type: "text/javascript; charset=utf-8" },
  ],
  ["/favicon.ico", { body: Buffer.from([0, 1]), type: "image/x-icon" }],
]);
const server = createStaticServer({ service: "web", files });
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

describe("the static server of the console", () => {
  it("answers /healthz like every service", async () => {
    const response = await fetch(`${base}/healthz`);
    expect(await response.json()).toEqual({ status: "ok", service: "web" });
  });

  it("serves hashed assets for a year, other files revalidated", async () => {
    const asset = await fetch(`${base}/assets/index-abc.js`);
    expect(asset.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(asset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(await asset.text()).toBe("console.log(1)");
    expect((await fetch(`${base}/favicon.ico`)).headers.get("cache-control")).toBe("no-cache");
  });

  it.each(["/", "/tokens", "/messages/123", "/index.html", "/../../etc/passwd", "/%2e%2e/secret"])(
    "answers %s with the console, never with something outside it",
    async (path) => {
      const response = await fetch(`${base}${path}`);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('<div id="root"></div>');
      expect(response.headers.get("cache-control")).toBe("no-cache");
    },
  );

  it("answers 404 for a missing asset, which a stale page may ask for", async () => {
    expect((await fetch(`${base}/assets/gone.js`)).status).toBe(404);
  });

  it("sends the security headers, and refuses other methods", async () => {
    const response = await fetch(`${base}/`);
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      expect(response.headers.get(name)).toBe(value);
    }
    const post = await fetch(`${base}/`, { method: "POST" });
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD");
  });

  // docs/threat-model.md: no inline script or style, no code made from text, nothing from elsewhere.
  it("keeps its Content Security Policy strict", () => {
    const policy = SECURITY_HEADERS["content-security-policy"] ?? "";
    const directives = policy.split("; ");
    for (const directive of [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self'",
      "connect-src 'self'",
      "object-src 'none'",
      "base-uri 'none'",
      "frame-ancestors 'none'",
      "require-trusted-types-for 'script'",
      "trusted-types default",
    ]) {
      expect(directives).toContain(directive);
    }
    expect(policy).not.toMatch(/unsafe-|\*|https?:/);
  });

  it("closes the connection of a client that stopped reading its answer", async () => {
    const large = createStaticServer({
      service: "web",
      files: new Map([
        ["/index.html", { body: Buffer.from("console"), type: "text/html; charset=utf-8" }],
        // More than the sockets of the two ends hold.
        ["/assets/large.js", { body: Buffer.alloc(32 * 1024 * 1024), type: "text/javascript" }],
      ]),
    });
    expect(large.timeout).toBe(30_000);
    large.timeout = 200;
    await new Promise<void>((resolve) => large.listen(0, "127.0.0.1", resolve));
    const closed = new Promise<void>((resolve) => {
      large.once("connection", (socket) => socket.once("close", () => resolve()));
    });
    const client = connect((large.address() as AddressInfo).port, "127.0.0.1").pause();
    client.on("error", () => {});
    client.write("GET /assets/large.js HTTP/1.1\r\nhost: x\r\n\r\n");
    await closed;
    client.destroy();
    await new Promise<void>((resolve) => large.close(() => resolve()));
  });

  it("refuses to start without an index.html", () => {
    expect(() => createStaticServer({ service: "web", files: new Map() })).toThrow(/index\.html/);
  });
});

describe("loadFiles", () => {
  it("reads every file of the built console by its URL path, with its media type", () => {
    const root = mkdtempSync(join(tmpdir(), "console-"));
    mkdirSync(join(root, "assets"));
    writeFileSync(join(root, "index.html"), "<div></div>");
    writeFileSync(join(root, "assets", "app.js"), "x");
    const files = loadFiles(root);
    expect([...files.keys()].sort()).toEqual(["/assets/app.js", "/index.html"]);
    expect(files.get("/assets/app.js")?.type).toBe("text/javascript; charset=utf-8");
  });
});
