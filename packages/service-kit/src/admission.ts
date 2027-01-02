import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { isSafeId } from "./context.ts";
import { defaultRegistry, type Registry } from "./metrics.ts";
import { type PlaceLimits, Places, type Refusal } from "./places.ts";

/*
 * What an HTTP server does past its capacity: each class of requests has a number of places, a few
 * requests wait for one, and the rest is refused at once.
 *
 * A place stands for the work of the service, never for the patience of a client. A client may send
 * its request, or read its answer, as slowly as it likes: if it held a place meanwhile, a few slow
 * ones would stop all the others. So a place is taken when there is something to do, and given back
 * while the client sends its body (yieldPlace) and once the answer is handed over. The slow clients
 * are counted apart: past `slowClients`, the slowest is cut off. A request that waits for another one
 * to end gives its place back too, and its client, which is not what it waits for, is not counted.
 */

export interface RequestClass extends PlaceLimits {
  /**
   * Keeps the place until the client has read the whole answer: for answers that take memory or a
   * file while they are read. When a request is refused for lack of a place, the slowest of the
   * clients that have been reading for more than `readingGraceMs` is cut off.
   */
  readonly untilRead?: boolean;
}

export interface AdmissionOptions<Class extends string = string> {
  /**
   * The classes of requests, each with places of its own, so that one class at its limit takes
   * nothing from the others: files that flood in do not stop the console.
   */
  readonly classes: Readonly<Record<Class, RequestClass>>;
  /**
   * The class of a request, from its method and its path ({@link pathOf}): decided before anything
   * is read or looked up. `undefined` lets it through whatever the load, which is for what costs
   * nothing. The probes (`/healthz`, `/readyz`) always pass.
   */
  readonly classOf: (method: string, path: string) => Class | undefined;
  /**
   * Longest time from the moment a request has its place to the end of its answer, in milliseconds:
   * then its connection is cut and its place given back, whether its client reads too slowly or its
   * handler never ends. Above the longest route of the service.
   */
  readonly answerTimeoutMs: number;
  /** Clients sending a body or reading an answer for more than a second, at once. Default 64. */
  readonly slowClients?: number;
  /** See `RequestClass.untilRead`. Default 30 s. */
  readonly readingGraceMs?: number;
  readonly registry?: Registry;
  /** From 0 to 1; spreads the retries of the clients that are refused together. */
  readonly random?: () => number;
}

export interface Admission {
  /** Refuses the requests that wait, and the next ones. `startService` calls it at shutdown. */
  close(): void;
}

const admissions = new WeakMap<Server, Admission>();

/** What {@link limitRequests} put in front of a server, if it was called for it. */
export const admissionOf = (server: Server): Admission | undefined => admissions.get(server);

/** A refused client is asked to come back after 1 to this many seconds, at random. */
const RETRY_AFTER_SPREAD_S = 5;

/**
 * How long a client may go on sending the body of a request that is already answered (refused, its
 * token unknown): Node.js throws it away, which for a large or a slow body would last as long as a
 * request may. Then its connection is cut. Cutting it at once would often lose the answer, and the
 * client would see a network error instead of the reason.
 */
const LINGER_MS = 1_000;

/** A client that sends or reads for less than this is not slow. */
const SLOW_AFTER_MS = 1_000;
const DEFAULT_SLOW_CLIENTS = 64;
const DEFAULT_READING_GRACE_MS = 30_000;

/**
 * The path of a request as a router reads it: without the query, without the scheme and the host of
 * an absolute target (`GET http://api/messages`), and with its characters decoded, so that no other
 * way of writing a path (`/%6dessages`) is in another class than the route it ends at. A path that
 * cannot be decoded is given as it is: no route has it.
 */
export function pathOf(request: IncomingMessage): string {
  const target = (request.url ?? "").split(/[?#]/, 1)[0] ?? "";
  const path = target.startsWith("/")
    ? target
    : target.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, "") || "/";
  if (!path.includes("%")) return path;
  try {
    return decodeURI(path);
  } catch {
    return path;
  }
}

const PROBES = new Set(["/healthz", "/readyz"]);

/** What a connection has carried, both ways, without what still waits to leave. */
const carried = ({ bytesRead, bytesWritten, writableLength }: Socket): number =>
  bytesRead + bytesWritten - writableLength;

/** Since when a client sends or reads, and what its connection had carried then. */
interface Pace {
  readonly since: number;
  readonly carried: number;
}

const paceOf = (socket: Socket): Pace => ({ since: performance.now(), carried: carried(socket) });

/**
 * The slowest of some clients, by what their connections carry in a second, among those that have
 * taken `atLeastMs`; undefined when there is none. The slowest, and not the one that has taken the
 * longest: a client that means to hold something for little is cut before one on a slow line that
 * goes on.
 */
function slowest<T>(
  clients: Iterable<readonly [T, Pace]>,
  socketOf: (client: T) => Socket,
  atLeastMs: number,
): T | undefined {
  const now = performance.now();
  let found: T | undefined;
  let least = Number.POSITIVE_INFINITY;
  for (const [client, pace] of clients) {
    const took = now - pace.since;
    if (took < atLeastMs) continue;
    const rate = (carried(socketOf(client)) - pace.carried) / took;
    if (rate < least) {
      least = rate;
      found = client;
    }
  }
  return found;
}

/** The clients that are sending a body or reading an answer, without a place. */
class ClientsAtTheirPace {
  readonly #most: number;
  readonly #onCut: () => void;
  readonly #paces = new Map<IncomingMessage, Pace>();

  constructor(most: number, onCut: () => void) {
    this.#most = most;
    this.#onCut = onCut;
  }

  get size(): number {
    return this.#paces.size;
  }

  /**
   * One more. Past the limit, the slowest is cut off, unless all have taken less than a second: a
   * client with a usual connection is done by then.
   */
  add(request: IncomingMessage): void {
    this.#paces.set(request, paceOf(request.socket));
    if (this.#paces.size <= this.#most) return;
    const cut = slowest(this.#paces, ({ socket }) => socket, SLOW_AFTER_MS);
    if (cut === undefined) return;
    this.#paces.delete(cut);
    this.#onCut();
    cut.socket.destroy();
  }

  delete(request: IncomingMessage): void {
    this.#paces.delete(request);
  }
}

/** A request that was given a place. */
interface Visit {
  hold(work: Promise<unknown>): void;
  yield(waitsFor: "client" | "service"): void;
  retake(): Promise<Refusal | "left" | undefined>;
}

const visits = new WeakMap<IncomingMessage, Visit>();

/**
 * Keeps the place of a request until `work` settles, even if its client leaves or its answer is sent
 * before: a place is given back when the work it stands for is over. Otherwise clients that give up
 * and try again would pile up work behind the limit. It returns `work`, whose rejection is still its
 * caller's to handle. Anything but a promise, and a request without a place, it leaves alone.
 */
export function holdPlace<T>(request: IncomingMessage, work: T): T {
  // Promises only: a `Reply` of Fastify has a `then` too, which may never be called back.
  if (work instanceof Promise) visits.get(request)?.hold(work);
  return work;
}

/**
 * Gives the place of a request back while the service only waits for its client: for the rest of a
 * body, or to read the answer. Call it once what must be known before reading a body is known (the
 * caller's token), and {@link retakePlace} before going on with the work.
 *
 * `"service"` is for a request that waits for others of the service to end, whose client has nothing
 * to do meanwhile: it is not one of the slow clients, which are cut off past their number. Whoever
 * makes it wait bounds how many wait, and for how long.
 */
export function yieldPlace(
  request: IncomingMessage,
  waitsFor: "client" | "service" = "client",
): void {
  visits.get(request)?.yield(waitsFor);
}

/**
 * Takes a place again after {@link yieldPlace}, ahead of the requests that have had none. It resolves
 * with undefined once the work can go on, and otherwise with why it cannot: the refusal, to answer
 * with {@link refusalOf}, or `left` when the client is gone and there is nothing to answer.
 */
export function retakePlace(request: IncomingMessage): Promise<Refusal | "left" | undefined> {
  return visits.get(request)?.retake() ?? Promise.resolve(undefined);
}

/** What a refused client is told, in the words of the contract (`Problem`), and when to retry. */
export function refusalOf(
  reason: Refusal,
  random: () => number = Math.random,
): { readonly retryAfterSeconds: number; readonly code: string; readonly detail: string } {
  const retryAfterSeconds = 1 + Math.floor(random() * RETRY_AFTER_SPREAD_S);
  return reason === "closing"
    ? {
        retryAfterSeconds,
        code: "SHUTTING_DOWN",
        detail: "This replica is shutting down. Retry: another one will answer.",
      }
    : {
        retryAfterSeconds,
        code: "OVERLOADED",
        detail: `This replica has as many requests as it can handle. Nothing was done: retry in ${retryAfterSeconds} seconds.`,
      };
}

function countersOf(registry: Registry) {
  return {
    refused: registry.counter(
      "libredi_http_requests_refused_total",
      "Requests refused for lack of a place, by class and reason (full, waited or closing).",
      ["class", "reason"],
    ),
    cut: registry.counter(
      "libredi_http_clients_cut_total",
      "Connections cut, by reason: late (the answer was not over in time), slow (too many clients sent or read slowly), reading (others waited for the place of the answer) or pipelined (a second request before the first was answered).",
      ["reason"],
    ),
    waited: registry.histogram(
      "libredi_http_place_wait_seconds",
      "Time requests that had to wait for a place waited, by class, when they got one.",
      ["class"],
      [0.001, 0.005, 0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5],
    ),
  };
}

/** What the gauges of a registry read: those of the server that was limited last. */
const gauged = new WeakMap<
  Registry,
  { places: ReadonlyMap<string, Places>; clients: ClientsAtTheirPace }
>();

function gaugesOf(registry: Registry): void {
  const perClass = (name: string, help: string, read: (place: Places) => number) =>
    registry.gauge(name, help, ["class"], (gauge) => {
      for (const [label, place] of gauged.get(registry)?.places ?? []) {
        gauge.set({ class: label }, read(place));
      }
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
  registry.gauge(
    "libredi_http_clients_at_their_pace",
    "Requests without a place while their client sends the body or reads the answer.",
    [],
    (gauge) => gauge.set(undefined, gauged.get(registry)?.clients.size ?? 0),
  );
}

function refuse(
  request: IncomingMessage,
  response: ServerResponse,
  reason: Refusal,
  random: () => number,
): void {
  const { retryAfterSeconds, code, detail } = refusalOf(reason, random);
  const requestId = request.headers["x-request-id"];
  const safeId = isSafeId(requestId) ? requestId : undefined;
  const body = JSON.stringify({
    type: "about:blank",
    title: "Service Unavailable",
    status: 503,
    code,
    detail,
    ...(safeId === undefined ? {} : { requestId: safeId }),
  });
  response.writeHead(503, {
    "content-type": "application/problem+json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "retry-after": String(retryAfterSeconds),
    ...(safeId === undefined ? {} : { "x-request-id": safeId }),
    ...(reason === "closing" ? { connection: "close" } : {}),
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
  if (admissions.has(server)) throw new Error("the requests of this server are limited already");
  const registry = options.registry ?? defaultRegistry;
  const random = options.random ?? Math.random;
  const readingGraceMs = options.readingGraceMs ?? DEFAULT_READING_GRACE_MS;
  const counters = countersOf(registry);
  const places = new Map<string, Places>();
  /** In a class that keeps its places until the answers are read: who has one. */
  const readers = new Map<string, Map<IncomingMessage, Pace>>();
  for (const [label, { untilRead, ...limits }] of Object.entries<RequestClass>(options.classes)) {
    places.set(label, new Places(limits));
    if (untilRead === true) readers.set(label, new Map());
  }
  const clients = new ClientsAtTheirPace(options.slowClients ?? DEFAULT_SLOW_CLIENTS, () =>
    counters.cut.inc({ reason: "slow" }),
  );
  gauged.set(registry, { places, clients });
  gaugesOf(registry);

  const listeners = server.listeners("request") as ((
    request: IncomingMessage,
    response: ServerResponse,
  ) => unknown)[];
  /** The connections with a request that is not answered yet. */
  const busy = new WeakSet<Socket>();
  /** The requests whose client waits for `100 Continue` before it sends the body. */
  const expecting = new WeakSet<IncomingMessage>();

  const handle = (request: IncomingMessage, response: ServerResponse) => {
    if (expecting.has(request)) response.writeContinue();
    for (const listener of listeners) listener.call(server, request, response);
  };

  /** Makes room in a class whose places are held by clients that read slowly. */
  const cutReader = (label: string) => {
    const cut = slowest(readers.get(label) ?? [], ({ socket }) => socket, readingGraceMs);
    if (cut === undefined) return;
    counters.cut.inc({ reason: "reading" });
    cut.socket.destroy();
  };

  /** The request has its first place: the service starts, and the place follows what it does. */
  const begin = (
    request: IncomingMessage,
    response: ServerResponse,
    label: string,
    place: Places,
  ): void => {
    let hasPlace = true;
    /** Promises the place is held for. */
    let works = 0;
    /** The answer needs the place no more. */
    let answered = false;
    let closed = false;
    /** While it waits to have a place again, and how to stop waiting. */
    let waitingAgain: Promise<Refusal | "left" | undefined> | undefined;
    let stopWaiting = () => {};

    const settle = () => {
      if (hasPlace && answered && works === 0) {
        hasPlace = false;
        place.leave();
      }
      if (closed && !hasPlace) clearTimeout(timer);
    };
    const timer = setTimeout(() => {
      if (!closed) {
        counters.cut.inc({ reason: "late" });
        request.socket.destroy();
      }
      // Whatever still runs: a handler that never ends must not keep the place for ever.
      works = 0;
      answered = true;
      settle();
    }, options.answerTimeoutMs);
    timer.unref();

    const reading = readers.get(label);
    reading?.set(request, paceOf(request.socket));
    // The whole answer is handed over: what remains is for the client to read it.
    response.once("prefinish", () => {
      // An answer written to a client that has left ends all the same, after the connection: nobody
      // reads it.
      if (reading !== undefined || closed) return;
      clients.add(request);
      answered = true;
      settle();
    });
    response.once("close", () => {
      closed = true;
      answered = true;
      reading?.delete(request);
      clients.delete(request);
      stopWaiting();
      settle();
    });

    visits.set(request, {
      hold(work) {
        if (!hasPlace) return;
        works += 1;
        const release = () => {
          works = Math.max(0, works - 1);
          settle();
        };
        work.then(release, release);
      },
      yield(waitsFor) {
        // From a client that has left, nothing more comes: what it sent is worked on with its place.
        // But a request that waits for others waits without one, its client there or not.
        if (!hasPlace || (closed && waitsFor === "client")) return;
        hasPlace = false;
        if (waitsFor === "client") clients.add(request);
        place.leave();
        settle();
      },
      retake() {
        clients.delete(request);
        if (hasPlace) return Promise.resolve(undefined);
        if (closed) return Promise.resolve("left");
        if (waitingAgain !== undefined) return waitingAgain;
        // With a place free, it ends before there is anything to wait for, or to keep.
        let over = false;
        const waiting = new Promise<Refusal | "left" | undefined>((resolve) => {
          const end = (outcome: Refusal | "left" | undefined) => {
            over = true;
            waitingAgain = undefined;
            resolve(outcome);
          };
          const leaveQueue = place.enter(
            () => {
              // Its connection is gone, and its "close" still to come: nothing to go on for.
              if (request.socket.destroyed) {
                place.leave();
                end("left");
                return;
              }
              hasPlace = true;
              end(undefined);
            },
            (reason) => {
              counters.refused.inc({ class: label, reason });
              end(reason);
            },
            { returning: true },
          );
          stopWaiting = () => {
            leaveQueue();
            end("left");
          };
        });
        if (!over) waitingAgain = waiting;
        return waiting;
      },
    });
    try {
      handle(request, response);
    } catch (error) {
      // An exception nobody caught, as without a limit: and not one of the request whose end made
      // room for this one, which is what is running.
      queueMicrotask(() => {
        throw error;
      });
    }
  };

  server.removeAllListeners("request");
  server.on("request", (request: IncomingMessage, response: ServerResponse) => {
    const { socket } = request;
    // HTTP/1.1 lets a client send its next requests before the first is answered. Node.js would run
    // them all at once, and none could be answered, nor its place given back, before the first. No
    // proxy or client of Libredi does it: the connection is cut, and the client sends them again.
    if (busy.has(socket)) {
      if (!socket.destroyed) counters.cut.inc({ reason: "pipelined" });
      socket.destroy();
      return;
    }
    busy.add(socket);
    response.once("finish", () => {
      busy.delete(socket);
      cutLateBody(request);
    });

    const path = pathOf(request);
    const label = PROBES.has(path) ? undefined : options.classOf(request.method ?? "", path);
    const place = label === undefined ? undefined : places.get(label);
    if (label === undefined || place === undefined) {
      handle(request, response);
      return;
    }

    /** When it began to wait; undefined for a request that found a place at once. */
    let waitingSince: number | undefined;
    const waiting = place.waiting;
    const leaveQueue = place.enter(
      () => {
        if (waitingSince !== undefined) {
          counters.waited.observe({ class: label }, (performance.now() - waitingSince) / 1000);
        }
        // Gone while it waited, its "close" still to come: nothing to do for it.
        if (socket.destroyed) place.leave();
        else begin(request, response, label, place);
      },
      (reason) => {
        counters.refused.inc({ class: label, reason });
        refuse(request, response, reason, random);
        cutReader(label);
      },
    );
    if (place.waiting > waiting) {
      waitingSince = performance.now();
      // A client that leaves while it waits takes nobody's place.
      response.once("close", leaveQueue);
    }
  });
  // Without this listener, Node.js invites the client to send its body even when it is refused here.
  server.on("checkContinue", (request: IncomingMessage, response: ServerResponse) => {
    expecting.add(request);
    server.emit("request", request, response);
  });

  const admission: Admission = {
    close: () => {
      for (const place of places.values()) place.close();
    },
  };
  admissions.set(server, admission);
  return admission;
}
