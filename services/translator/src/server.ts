import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { type Archive, ArchiveError } from "@libredi/archive";
import { MappingError } from "@libredi/mapping";
import {
  createMappingPool,
  type MappingPool,
  type MappingSource,
  mappingSource,
  timeFor,
} from "@libredi/mapping/pool";
import {
  createHealthServer,
  createLogger,
  defaultRegistry,
  errorDetails,
  errorFields,
  type Registry,
  readLogLevel,
} from "@libredi/service-kit";
import {
  ArchiveUnavailableError,
  directoryArchive,
  InputTooLargeError,
  readInput,
  sizeOf,
  storeOutput,
  withinTime,
} from "./archive.ts";
import { type Config, LONGEST_MS, MAX_REQUEST_BYTES, readConfig } from "./config.ts";
import { type TranslatorMetrics, translatorMetrics } from "./metrics.ts";
import { CallerLeftError, FairPlaces, NoPlaceError } from "./places.ts";
import { type Problem, sendJson, sendProblem } from "./problem.ts";
import { Readiness } from "./readiness.ts";
import {
  BodyTooLargeError,
  type CanonicalDocument,
  parseRunMappingRequest,
  readBody,
} from "./request.ts";

export const SERVICE = "translator";
const RUN_PATH = "/v1/mappings/run";
const READY_PATH = "/readyz";
/** What the metrics and the spans name: any other path is `other`. */
export const ROUTES: readonly string[] = [RUN_PATH, READY_PATH];

/** What the routes work with. A replica has its own and shares nothing with another one. */
export interface App {
  readonly archive: Archive | undefined;
  readonly pool: MappingPool;
  readonly places: FairPlaces;
  readonly config: Config;
  readonly readiness: Readiness;
  readonly metrics: TranslatorMetrics;
  /**
   * The replica is stopping: it takes nothing new, and gives back what waits, which another replica
   * can do. The documents that have a place go on.
   */
  drain(): void;
  close(): Promise<void>;
}

export function createApp(
  config: Config,
  given?: Archive,
  registry: Registry = defaultRegistry,
): App {
  const archive =
    given ?? (config.archiveDir === undefined ? undefined : directoryArchive(config.archiveDir));
  // Bundled by esbuild, `import.meta.url` is dist/main.js, and the worker thread and the worker
  // process are dist/worker.js and dist/worker-process.js beside it.
  const bundled = import.meta.url.endsWith(".js");
  const pool = createMappingPool({
    size: config.poolSize,
    limits: { timeoutMs: config.timeoutMs },
    longestMs: LONGEST_MS,
    memoryMb: config.memoryMb,
    isolation: config.isolation,
    idleMs: config.idleMs,
    // Well under the 30 s after which the worker service gives the call up.
    startMs: 10_000,
    onAnswer: () => readiness.workerAnswered(),
    onWorkerEnd: (reason, error) => {
      metrics.workerEnded(reason);
      if (reason !== "failed") return;
      readiness.workerFailed();
      // The text is the pool's own: how the process ended, and nothing of its document.
      logger.warn("a worker failed", { reason: error?.message });
    },
    ...(bundled
      ? {
          workerUrl: new URL("./worker.js", import.meta.url),
          processUrl: new URL("./worker-process.js", import.meta.url),
        }
      : {}),
  });
  // Twice the workers: while one maps, the next document of each is read, and the last one written.
  const places = new FairPlaces({
    places: config.poolSize * 2,
    // One worker is kept for the small ones while there are some. A large one never waits for a worker
    // with a place that a small one could have: that one is then the next, whatever it waits for.
    large: Math.max(1, config.poolSize - 1),
    largeAlone: config.poolSize,
    quietMs: QUIET_MS,
    maxWaitMs: config.maxWaitMs,
  });
  const logger = createLogger({ service: SERVICE });
  const metrics = translatorMetrics(registry, { pool, places, workers: config.poolSize });
  const nothing = mappingSource({ fields: { ready: { expression: "true" } } });
  const readiness = new Readiness({
    service: SERVICE,
    archive,
    mapOne: () => pool.runJson(nothing, new TextEncoder().encode("{}")),
    onChange(ready, failed) {
      if (ready) logger.info("ready again");
      for (const [check, error] of Object.entries(failed)) {
        logger.warn("not ready", {
          check,
          ...(typeof error === "string" ? { reason: error } : errorFields(error)),
        });
      }
    },
  });
  return {
    archive,
    pool,
    places,
    config,
    metrics,
    readiness,
    drain() {
      readiness.close();
      places.close();
    },
    close: () => pool.close(),
  };
}

/** How long after the last small document a worker is still kept for the next one. */
const QUIET_MS = 10_000;

/** A document of this size takes about 100 ms of a worker, where most take a few. */
const LARGE_BYTES = 512 * 1024;
/**
 * The longest a document may have, whatever its size: a second less than its call, so that one that
 * uses it all is told so, and not given back to be sent again.
 */
const LONGEST_DOCUMENT_MS = LONGEST_MS - 1000;
/** What a document costs a worker, in milliseconds, as far as its size says (ADR 11). */
const costOf = (bytes: number): number => 2 + bytes * 0.00018;

const JSON_MEDIA_TYPE = /^application\/json\s*(;.*)?$/i;
const TRACEPARENT = /^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/;

function logFailure(problem: Problem, request: IncomingMessage, error?: unknown): void {
  const traceparent = request.headers["traceparent"];
  console.error(
    JSON.stringify({
      time: new Date().toISOString(),
      // A replica that is full says so, as it must: the metrics count it, and nothing is wrong with it.
      level: problem.type === "overloaded" ? "warn" : "error",
      service: SERVICE,
      msg: "request failed",
      status: problem.status,
      problem: problem.type,
      ...(typeof traceparent === "string" && TRACEPARENT.test(traceparent) ? { traceparent } : {}),
      // The kind of error only: its text can quote the document it failed on (#400, ADR 14).
      ...(error === undefined ? {} : errorFields(error)),
    }),
  );
  if (error !== undefined && readLogLevel() === "debug") {
    console.error(
      JSON.stringify({
        time: new Date().toISOString(),
        level: "debug",
        service: SERVICE,
        msg: "request failed",
        ...errorDetails(error),
      }),
    );
  }
}

const overloaded = (detail: string): Problem => ({
  type: "overloaded",
  title: "Overloaded",
  status: 503,
  detail,
  retryAfter: 1,
});

/** What went wrong in a call, as the problem to answer with. */
function problemOf(error: unknown): { problem: Problem; unexpected: boolean } {
  if (error instanceof NoPlaceError) {
    const detail =
      error.reason === "waited"
        ? "This replica is busy, and the call has waited as long as it may."
        : "This replica is stopping: try another one.";
    return { unexpected: false, problem: overloaded(detail) };
  }
  if (error instanceof BodyTooLargeError) {
    return {
      unexpected: false,
      problem: {
        type: "payload-too-large",
        title: "Payload Too Large",
        status: 413,
        detail: error.message,
      },
    };
  }
  if (error instanceof InputTooLargeError) {
    return {
      unexpected: false,
      problem: {
        type: "input-too-large",
        title: "Input too large",
        status: 422,
        detail: error.message,
      },
    };
  }
  if (error instanceof ArchiveError) {
    if (error.code === "NOT_FOUND") {
      return {
        unexpected: false,
        problem: {
          type: "archive-object-not-found",
          title: "Not found in the archive",
          status: 404,
          detail: `The archive has no file ${error.address ?? "with that SHA-256"}.`,
        },
      };
    }
    if (error.code === "CORRUPTED") {
      return {
        unexpected: true,
        problem: {
          type: "archive-corrupted",
          title: "Archive file damaged",
          status: 500,
          detail: `${error.address === null ? "A file of the archive" : `The archive file ${error.address}`} does not match its SHA-256.`,
        },
      };
    }
    if (error.code === "INVALID_ADDRESS") {
      return {
        unexpected: false,
        problem: {
          type: "invalid-request",
          title: "Invalid request",
          status: 400,
          detail: error.message,
        },
      };
    }
    // HASH_MISMATCH cannot happen here: the translator does not say what it expects to store.
  }
  if (error instanceof ArchiveUnavailableError) {
    return {
      unexpected: true,
      problem: {
        type: "archive-unavailable",
        title: "Archive unavailable",
        status: 503,
        detail: "The archive does not answer.",
        retryAfter: 1,
      },
    };
  }
  if (error instanceof MappingError) {
    if (error.code === "WORKER_FAILED") {
      return {
        unexpected: true,
        problem: {
          type: "worker-failed",
          title: "Worker failed",
          status: 503,
          detail: error.message,
          retryAfter: 1,
        },
      };
    }
    if (error.code === "BUSY") {
      return { unexpected: false, problem: overloaded(error.message) };
    }
    if (error.code === "INVALID_INPUT") {
      return {
        unexpected: false,
        problem: {
          type: "input-not-json",
          title: "Input is not JSON",
          status: 422,
          detail: "The input file is not a JSON document in UTF-8.",
        },
      };
    }
    return {
      unexpected: false,
      problem: {
        type: "mapping-failed",
        title: "The mapping failed",
        status: 422,
        detail: error.message,
        code: error.code,
        ...(error.limit === undefined ? {} : { limit: error.limit }),
        field: error.field,
        position: error.position,
      },
    };
  }
  return {
    unexpected: true,
    problem: { type: "internal-error", title: "Internal Server Error", status: 500 },
  };
}

/** A call that is refused for a reason of its own, which is a problem to answer with. */
class Refusal extends Error {
  readonly problem: Problem;

  constructor(problem: Problem) {
    super(problem.title);
    this.problem = problem;
  }
}

/** Maps a document, and says what it took of a worker, and which limit stopped it, if one did. */
async function runMeasured(
  { pool, metrics, config }: App,
  mapping: MappingSource,
  bytes: Uint8Array,
  until: number,
  spent: (workerMs: number) => void,
): Promise<Uint8Array> {
  let started: number | undefined;
  try {
    return await pool.runJson(mapping, bytes, {
      timeoutMs: Math.min(LONGEST_DOCUMENT_MS, timeFor(bytes.length, config.timeoutMs)),
      until,
      onStart() {
        started ??= performance.now();
      },
    });
  } catch (error) {
    if (error instanceof MappingError && error.limit !== undefined) metrics.limited(error.limit);
    throw error;
  } finally {
    if (started !== undefined) {
      const ms = performance.now() - started;
      spent(ms);
      metrics.ran(ms / 1000);
    }
  }
}

/** What a mapping gave: its reference, and the schema it was checked against, if it has one. */
interface RunMappingResponse {
  readonly output: { readonly sha256: string; readonly size: number };
  readonly canonical?: CanonicalDocument;
}

/**
 * One call. The document stays a file here: a worker, which has limits, reads it and writes its
 * output, and this process, which has every other call, only carries the bytes, once it is the turn
 * of the document. `held` receives the calls to the archive, which may outlast the answer. `left` is
 * aborted when the caller is gone: what was not started for it is not.
 */
async function runMapping(
  app: App,
  request: IncomingMessage,
  held: Promise<unknown>[],
  left: AbortSignal,
): Promise<RunMappingResponse> {
  const contentType = request.headers["content-type"];
  if (contentType === undefined || !JSON_MEDIA_TYPE.test(contentType)) {
    throw new Refusal({
      type: "unsupported-media-type",
      title: "Unsupported Media Type",
      status: 415,
      detail: "The request must be application/json.",
    });
  }
  const parsed = parseRunMappingRequest(await readBody(request, MAX_REQUEST_BYTES));
  if (!parsed.ok) {
    throw new Refusal({
      type: "invalid-request",
      title: "Invalid request",
      status: 400,
      detail: parsed.detail,
      ...(parsed.errors === undefined ? {} : { errors: parsed.errors }),
    });
  }

  const { archive } = app;
  if (archive === undefined) {
    throw new Refusal({
      type: "archive-not-configured",
      title: "Archive not configured",
      status: 503,
      detail: "This replica has no archive: set ARCHIVE_DIR.",
    });
  }
  const { mapping, input, canonical } = parsed.value;
  const { maxInputBytes, archiveTimeoutMs } = app.config;
  // All its steps together, its turn and its mapping included: past that, the caller gives the call up
  // and sends it again.
  const until = performance.now() + LONGEST_MS;
  const archiveMs = () => Math.max(1, Math.min(archiveTimeoutMs, until - performance.now()));
  // Its size first: what it may cost decides its turn, and nothing is read before that.
  const size = await withinTime(archiveMs(), held, () =>
    sizeOf(archive, input.sha256, maxInputBytes),
  );
  let workerMs = 0;
  const asked = performance.now();
  const leave = await app.places
    .enter({ key: mapping.key, cost: costOf(size), large: size > LARGE_BYTES }, left)
    // Those that got no place too: under load, they are the ones that waited the longest.
    .finally(() => app.metrics.waited((performance.now() - asked) / 1000));
  try {
    if (left.aborted) throw new CallerLeftError();
    const bytes = await withinTime(archiveMs(), held, (signal) =>
      readInput(archive, input.sha256, maxInputBytes, signal),
    );
    if (left.aborted) throw new CallerLeftError();
    const output = await runMeasured(app, mapping, bytes, until, (ms) => {
      workerMs = ms;
    });
    const stored = await withinTime(archiveMs(), held, () => storeOutput(archive, output));
    // The worker of the pool held the output to it. Said in the answer, because the caller takes no
    // canonical document that was not checked, such as one of a translator of an earlier release.
    return { output: stored, ...(canonical === undefined ? {} : { canonical }) };
  } finally {
    void Promise.allSettled(held).then(() => leave(workerMs));
  }
}

function routes(app: App) {
  let inFlight = 0;
  return async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    const path = (request.url ?? "").split("?", 1)[0];
    if (app.readiness.closing) {
      // The caller opens its next connection to a replica that stays.
      response.setHeader("connection", "close");
    }
    if (path === READY_PATH && (request.method === "GET" || request.method === "HEAD")) {
      const report = await app.readiness.report();
      sendJson(response, report.status === "ready" ? 200 : 503, report);
      return true;
    }
    if (path !== RUN_PATH) {
      return false;
    }
    if (request.method !== "POST") {
      response.setHeader("allow", "POST");
      sendProblem(response, {
        type: "method-not-allowed",
        title: "Method Not Allowed",
        status: 405,
      });
      return true;
    }
    if (app.readiness.closing) {
      sendProblem(response, overloaded("This replica is stopping: try another one."));
      return true;
    }
    if (inFlight >= app.config.maxInFlight) {
      sendProblem(
        response,
        overloaded("This replica is busy: try again, on another replica if there is one."),
      );
      return true;
    }
    inFlight += 1;
    const held: Promise<unknown>[] = [];
    const caller = new AbortController();
    response.once("close", () => caller.abort());
    try {
      const answer = await runMapping(app, request, held, caller.signal);
      if (app.readiness.closing) response.setHeader("connection", "close");
      sendJson(response, 200, answer);
    } catch (error) {
      if (error instanceof CallerLeftError) return true;
      if (app.readiness.closing && !response.headersSent) response.setHeader("connection", "close");
      const { problem, unexpected } =
        error instanceof Refusal ? { problem: error.problem, unexpected: false } : problemOf(error);
      if (problem.status >= 500) {
        logFailure(problem, request, unexpected ? error : undefined);
      }
      sendProblem(response, problem);
    } finally {
      // Once its calls to the archive have ended too: those of a volume that hangs still hold their
      // memory, and calls that kept coming would add theirs without end.
      void Promise.allSettled(held).then(() => {
        inFlight -= 1;
      });
    }
    return true;
  };
}

/**
 * The translator's server: `/healthz`, `/readyz` and `POST /v1/mappings/run`. Closing the server closes the
 * pool of workers.
 */
export function createServer(app: App = createApp(readConfig())): Server {
  const server = createHealthServer({ service: SERVICE, handle: routes(app) });
  server.once("close", () => void app.close());
  return server;
}
