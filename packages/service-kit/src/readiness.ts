import type { IncomingMessage, Server, ServerResponse } from "node:http";

/** Resolves when a dependency can be used, rejects with the reason otherwise. */
export type ReadinessCheck = (signal: AbortSignal) => Promise<unknown>;

export type CheckResults = Record<string, "ok" | "failed">;

const CHECK_TIMEOUT_MS = 2_000;
/** How long the results of the checks serve every caller. */
const SHARED_MS = 1_000;

/**
 * Runs every check in parallel, each within the time limit, and reports failures to `onFailure`. One
 * that has not ended since the last time, which `unended` keeps, is waited for instead of being run
 * again: what it asks hangs, and a statement more at every probe would take the connections that the
 * work needs once it answers.
 */
async function runChecks(
  checks: Readonly<Record<string, ReadinessCheck>>,
  onFailure: (name: string, error: unknown) => void,
  timeoutMs: number,
  unended: Map<string, Promise<unknown>>,
): Promise<CheckResults> {
  const entries = await Promise.all(
    Object.entries(checks).map(async ([name, check]) => {
      const signal = AbortSignal.timeout(timeoutMs);
      const asked =
        unended.get(name) ??
        // In a promise of its own: a check may throw before it gives one.
        Promise.resolve(signal)
          .then(check)
          .finally(() => unended.delete(name));
      unended.set(name, asked);
      try {
        await Promise.race([
          asked,
          new Promise<never>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
        ]);
        return [name, "ok"] as const;
      } catch (error) {
        onFailure(name, error);
        return [name, "failed"] as const;
      }
    }),
  );
  return Object.fromEntries(entries);
}

/**
 * The checks, run once at a time and once a second at most, however many callers ask: /readyz needs
 * no token, and must not become a way to load what it checks.
 */
export function sharedChecks(
  checks: Readonly<Record<string, ReadinessCheck>>,
  onFailure: (name: string, error: unknown) => void,
  now: () => number = () => performance.now(),
  timeoutMs = CHECK_TIMEOUT_MS,
): () => Promise<CheckResults> {
  const unended = new Map<string, Promise<unknown>>();
  let running: Promise<CheckResults> | undefined;
  let last: { readonly at: number; readonly results: CheckResults } | undefined;
  return () => {
    if (last !== undefined && now() - last.at < SHARED_MS) return Promise.resolve(last.results);
    running ??= runChecks(checks, onFailure, timeoutMs, unended)
      .then((results) => {
        last = { at: now(), results };
        return results;
      })
      .finally(() => {
        running = undefined;
      });
    return running;
  };
}

/** Where a service is between its start and its end. */
export type ServicePhase = "starting" | "working" | "stopping";

/**
 * Answers `GET /readyz` in front of a server: whether the service can do its work now, which is not
 * whether its process answers (`/healthz`). 200 when it works and every check passes; 503 while it
 * starts, when a check fails, and as soon as it begins to stop. The body is the `Readiness` of the
 * contract.
 */
export function answerReadiness(
  server: Server,
  options: {
    readonly service: string;
    readonly phase: () => ServicePhase;
    readonly checks: () => Promise<CheckResults>;
  },
): void {
  const listeners = server.listeners("request") as ((
    request: IncomingMessage,
    response: ServerResponse,
  ) => unknown)[];
  const answer = async (request: IncomingMessage, response: ServerResponse) => {
    const checks = options.phase() === "working" ? await options.checks() : {};
    // Read again: the service may have begun to stop while the checks ran.
    const phase = options.phase();
    const ready = phase === "working" && Object.values(checks).every((result) => result === "ok");
    const body = JSON.stringify({
      status: ready ? "ready" : "not_ready",
      service: options.service,
      checks,
    });
    response.writeHead(ready ? 200 : 503, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(body),
      "cache-control": "no-store",
      ...(phase === "stopping" ? { connection: "close" } : {}),
    });
    response.end(request.method === "HEAD" ? undefined : body);
  };
  server.removeAllListeners("request");
  server.on("request", (request: IncomingMessage, response: ServerResponse) => {
    const path = (request.url ?? "").split("?", 1)[0];
    if (path === "/readyz" && (request.method === "GET" || request.method === "HEAD")) {
      void answer(request, response);
      return;
    }
    for (const listener of listeners) listener.call(server, request, response);
  });
}
