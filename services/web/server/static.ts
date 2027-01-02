import { readdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, relative, sep } from "node:path";

/** Media types of what Vite writes into dist. Anything else is served as bytes. */
const TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

/**
 * Scripts, styles and API calls come from this origin only; nothing may frame the console; and no
 * string of the page becomes HTML or a script (Trusted Types, src/trusted-types.ts).
 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; worker-src 'self'; manifest-src 'none'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types default",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  // Whatever proxy is in front: no other site's window keeps a handle on the console's, nor reads
  // its files, and the console asks for no device.
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
};

interface File {
  readonly body: Buffer;
  readonly type: string;
}

/** Every file under `root`, by URL path. The console is small: it is read once, at start-up. */
export function loadFiles(root: string): Map<string, File> {
  const files = new Map<string, File>();
  const walk = (folder: string) => {
    // The kind of each entry comes with the listing: no separate check that could race the read.
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) {
        walk(path);
      } else if (entry.isFile()) {
        const url = `/${relative(root, path).split(sep).join("/")}`;
        files.set(url, {
          body: readFileSync(path),
          type: TYPES[extname(entry.name)] ?? "application/octet-stream",
        });
      }
    }
  };
  walk(root);
  return files;
}

export interface StaticServerOptions {
  readonly service: string;
  /** Files by URL path, such as "/index.html" and "/assets/index-abc123.js". */
  readonly files: ReadonlyMap<string, File>;
}

/**
 * Serves the built console: its files, `index.html` for every other path (the router of the
 * single-page app runs in the browser), and `/healthz` like every service. Hashed assets under
 * /assets never change and are cached for a year; the rest is revalidated.
 */
export function createStaticServer(options: StaticServerOptions): Server {
  const index = options.files.get("/index.html");
  if (index === undefined) throw new Error("the console has no index.html: run vite build");
  const health = Buffer.from(JSON.stringify({ status: "ok", service: options.service }));

  const send = (
    request: IncomingMessage,
    response: ServerResponse,
    status: number,
    file: File,
    cache: string,
  ) => {
    response.writeHead(status, {
      ...SECURITY_HEADERS,
      "content-type": file.type,
      "content-length": file.body.byteLength,
      "cache-control": cache,
    });
    response.end(request.method === "HEAD" ? undefined : file.body);
  };

  const server = createServer({ connectionsCheckingInterval: 1_000 }, (request, response) => {
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.setHeader("allow", "GET, HEAD");
      send(
        request,
        response,
        405,
        { body: Buffer.from("Method Not Allowed"), type: TYPES[".txt"] ?? "" },
        "no-store",
      );
      return;
    }
    // Only the path is looked up: no file system access, so "..", "%2e" or "\\" lead nowhere.
    const path = (request.url ?? "/").split("?", 1)[0] ?? "/";
    if (path === "/healthz") {
      send(request, response, 200, { body: health, type: TYPES[".json"] ?? "" }, "no-store");
      return;
    }
    const file = options.files.get(path);
    if (file !== undefined && path !== "/index.html") {
      const immutable = path.startsWith("/assets/");
      send(
        request,
        response,
        200,
        file,
        immutable ? "public, max-age=31536000, immutable" : "no-cache",
      );
      return;
    }
    if (path.startsWith("/assets/")) {
      send(
        request,
        response,
        404,
        { body: Buffer.from("Not Found"), type: TYPES[".txt"] ?? "" },
        "no-store",
      );
      return;
    }
    send(request, response, 200, index, "no-cache");
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 5_000;
  server.keepAliveTimeout = 5_000;
  // A connection on which nothing moves: a client that stopped reading its answer. Every answer is
  // ready when it is asked for, so silence is never the server at work.
  server.timeout = 30_000;
  return server;
}
