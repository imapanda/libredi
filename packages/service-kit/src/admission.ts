import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { isSafeId } from "./context.ts";
import { defaultRegistry, type Registry } from "./metrics.ts";
import { type PlaceLimits, Places, type Refusal } from "./places.ts";

const admissions = new WeakMap<Server, Admission>();

/** What {@link limitRequests} put in front of a server, if it was called for it. */
export const admissionOf = (server: Server): Admission | undefined => admissions.get(server);

export interface AdmissionOptions<Class extends string = string> {
  /**
   * The classes of requests, each with places of its own, so that one class at its limit takes
   * nothing from the others: files that flood in do not stop the console.
   */
  readonly classes: Readonly<Record<Class, PlaceLimits>>;
  /**
   * The class of a request, from its method and its path ({@link pathOf}): decided before anything
   * is read or looked up. `undefined` lets it through whatever the load, which is for what
   * costs nothing. The probes (`/healthz`, `/readyz`) always pass.
   */
  readonly classOf: (method: string, path: string) => Class | undefined;
  /**
   * Longest time from the moment a request has its place to the end of its answer, in milliseconds:
   * then its connection is cut and its place given back, whether its client reads too slowly or its
   * handler never ends. Above the longest route of the service.
   */
  readonly answerTimeoutMs: number;
  readonly registry?: Registry;
  /** From 0 to 1; spreads the retries of the clients that are refused together. */
  readonly random?: () => number;
}

export interface Admission {
  /** Refuses the requests that wait, and the next ones. `startService` calls it at shutdown. */
  close(): void;
}

/** A refused client is asked to come back after 1 to this many seconds, at random. */
const RETRY_AFTER_SPREAD_S = 5;

/**
 * How long a client may go on sending the body of a request that is already answered (refused, its
 * token unknown): Node.js throws it away, which for a large or a slow body would last as long as a
 * request may. Then its connection is cut. Cutting it at once would often lose the answer, and the
 * client would see a network error instead of the reason.
 */
const LINGER_MS = 1_000;

/**
 * The path of a request as a router reads it: without the query, and with its characters decoded,
 * so that no other way of writing a path (`/%6dessages`) is in another class than the route it ends
 * at. A path that cannot be decoded is given as it is: no route has it.
 */
export function pathOf(request: IncomingMessage): string {
  const path = (request.url ?? "").split(/[?#]/, 1)[0] ?? "";
  if (!path.includes("%")) return path;
  try {
    return decodeURI(path);
  } catch {
    return path;
  }
}

const PROBES = new Set(["/healthz", "/readyz"]);

const WAIT_BUCKETS = [0.001, 0.005, 0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5];

/** What holds the place of a request: its answer, and the work that may outlive it. */
interface Hold {
  count: number;
  release(): void;
}

const holds = new WeakMap<IncomingMessage, Hold>();

/**
 * Keeps the place of a request until `work` settles, even if its client leaves or its answer is sent
 * before: a place is given back when the work it stands for is over. Otherwise clients that give up
 * and try again would pile up work behind the limit. For a value that is not a promise, or a request
 * without a place, it does nothing. It returns `work`.
 */
export function holdPlace<T>(request: IncomingMessage, work: T): T {
  const hold = holds.get(request);
  if (
    hold !== undefined &&
    typeof work === "object" &&
    work !== null &&
    typeof (work as { then?: unknown }).then === "function"
  ) {
    hold.count += 1;
    const release = () => hold.release();
    (work as unknown as PromiseLike<unknown>).then(release, release);
  }
  return work;
}

function metricsOf(registry: Registry, places: ReadonlyMap<string, Places>) {
  const perClass = (name: string, help: string, read: (place: Places) => number) =>
    registry.gauge(name, help, ["class"], (gauge) => {
      for (const [label, place] of places) gauge.set({ class: label }, read(place));
    });
  perClass(
    "libredi_http_places",
    "Requests of a class that this replica handles at once, at most.",
    (place) => place.limits.atOnce,
  );
  perClass(
    "libredi_http_places_taken",
    "Requests of a class that have a place.",
    (place) => place.taken,
  );
  perClass(
    "libredi_http_requests_waiting",
    "Requests of a class that wait for a place.",
    (place) => place.waiting,
  );
  return {
    refused: registry.counter(
      "libredi_http_requests_refused_total",
      "Requests refused for lack of a place, by class and reason (full, waited or closing).",
      ["class", "reason"],
    ),
    waited: registry.histogram(
      "libredi_http_place_wait_seconds",
      "Time requests that had to wait for a place waited, by class, when they got one.",
      ["class"],
      WAIT_BUCKETS,
    ),
    cut: registry.counter(
      "libredi_http_answers_cut_total",
      "Requests whose answer was not over in time, and whose connection was cut, by class.",
      ["class"],
    ),
  };
}

function refuse(
  request: IncomingMessage,
  response: ServerResponse,
  reason: Refusal,
  retryAfter: number,
): void {
  const closing = reason === "closing";
  const requestId = request.headers["x-request-id"];
  const safeId = isSafeId(requestId) ? requestId : undefined;
  const body = JSON.stringify({
    type: "about:blank",
    title: "Service Unavailable",
    status: 503,
    code: closing ? "SHUTTING_DOWN" : "OVERLOADED",
    detail: closing
      ? "This replica is shutting down. Retry: another one will answer."
      : `This replica has as many requests as it can handle. Nothing was done: retry in ${retryAfter} seconds.`,
    ...(safeId === undefined ? {} : { requestId: safeId }),
  });
  response.writeHead(503, {
    "content-type": "application/problem+json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "retry-after": String(retryAfter),
    ...(safeId === undefined ? {} : { "x-request-id": safeId }),
    ...(closing ? { connection: "close" } : {}),
  });
  response.end(request.method === "HEAD" ? undefined : body);
}

/** Cuts the connection of a client that is still sending its request a while after its answer. */
function cutLateBody(request: IncomingMessage): void {
  if (request.complete || request.destroyed) return;
  const timer = setTimeout(() => {
    if (!request.complete) request.socket.destroy();
  }, LINGER_MS);
  timer.unref();
  request.once("close", () => clearTimeout(timer));
}

/**
 * Puts a limit in front of a server, before anything of the service runs: each class of requests has
 * its places ({@link Places}), a request without one waits a moment, and the ones past that are
 * answered 503 with `Retry-After` and the code `OVERLOADED`, without their body being read. The
 * service then does as much useful work at ten times its capacity as at its capacity.
 *
 * Call it once, as the server is created (`createServer` of `startService`): before
 * {@link instrumentServer}, so that the time a request waits is part of the time it took.
 */
export function limitRequests<Class extends string>(
  server: Server,
  options: AdmissionOptions<Class>,
): Admission {
  const places = new Map<string, Places>(
    Object.entries<PlaceLimits>(options.classes).map(([label, limits]) => [
      label,
      new Places(limits),
    ]),
  );
  const metrics = metricsOf(options.registry ?? defaultRegistry, places);
  const random = options.random ?? Math.random;
  const listeners = server.listeners("request") as ((
    request: IncomingMessage,
    response: ServerResponse,
  ) => unknown)[];
  const handle = (request: IncomingMessage, response: ServerResponse) => {
    for (const listener of listeners) listener.call(server, request, response);
  };

  server.removeAllListeners("request");
  server.on("request", (request: IncomingMessage, response: ServerResponse) => {
    response.once("finish", () => cutLateBody(request));
    const path = pathOf(request);
    const label = PROBES.has(path) ? undefined : options.classOf(request.method ?? "", path);
    const place = label === undefined ? undefined : places.get(label);
    if (label === undefined || place === undefined) {
      handle(request, response);
      return;
    }

    /** When it began to wait; undefined for a request that found a place at once. */
    let waitingSince: number | undefined;
    const start = () => {
      if (waitingSince !== undefined) {
        metrics.waited.observe({ class: label }, (performance.now() - waitingSince) / 1000);
      }
      let over = false;
      const giveBack = () => {
        if (over) return;
        over = true;
        clearTimeout(timer);
        holds.delete(request);
        place.leave();
      };
      const hold: Hold = {
        count: 1,
        release: () => {
          hold.count -= 1;
          if (hold.count === 0) giveBack();
        },
      };
      const timer = setTimeout(() => {
        if (!response.writableFinished) {
          metrics.cut.inc({ class: label });
          response.destroy();
        }
        giveBack();
      }, options.answerTimeoutMs);
      timer.unref();
      holds.set(request, hold);
      response.once("close", hold.release);
      handle(request, response);
    };
    const waiting = place.waiting;
    const leaveQueue = place.enter(start, (reason) => {
      metrics.refused.inc({ class: label, reason });
      refuse(request, response, reason, 1 + Math.floor(random() * RETRY_AFTER_SPREAD_S));
    });
    if (place.waiting > waiting) {
      waitingSince = performance.now();
      // A client that leaves while it waits takes nobody's place.
      response.once("close", leaveQueue);
    }
  });

  const admission: Admission = {
    close: () => {
      for (const place of places.values()) place.close();
    },
  };
  admissions.set(server, admission);
  return admission;
}
