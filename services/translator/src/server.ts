import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { type Archive, ArchiveError } from "@libredi/archive";
import {
  CANONICAL_INVALID,
  canonicalProblemText,
  canonicalSide,
  outputProblem,
} from "@libredi/contracts/canonical-check";
import { MappingError } from "@libredi/mapping";
import { createMappingPool, type MappingPool } from "@libredi/mapping/pool";
import { createHealthServer, errorDetails, errorFields, readLogLevel } from "@libredi/service-kit";
import {
  ArchiveUnavailableError,
  directoryArchive,
  InputTooLargeError,
  readInput,
  storeOutput,
} from "./archive.ts";
import { type Config, MAX_REQUEST_BYTES, readConfig } from "./config.ts";
import { type Problem, sendJson, sendProblem } from "./problem.ts";
import { BodyTooLargeError, parseRunMappingRequest, readBody } from "./request.ts";

export const SERVICE = "translator";

/** What the routes work with. A replica has its own and shares nothing with another one. */
export interface App {
  readonly archive: Archive | undefined;
  readonly pool: MappingPool;
  readonly config: Config;
  close(): Promise<void>;
}

export function createApp(config: Config, archive?: Archive): App {
  // Bundled by esbuild, `import.meta.url` is dist/main.js, and the worker thread and the worker
  // process are dist/worker.js and dist/worker-process.js beside it.
  const bundled = import.meta.url.endsWith(".js");
  const pool = createMappingPool({
    size: config.poolSize,
    limits: { timeoutMs: config.timeoutMs },
    memoryMb: config.memoryMb,
    isolation: config.isolation,
    idleMs: config.idleMs,
    ...(bundled
      ? {
          workerUrl: new URL("./worker.js", import.meta.url),
          processUrl: new URL("./worker-process.js", import.meta.url),
        }
      : {}),
  });
  return {
    archive:
      archive ??
      (config.archiveDir === undefined ? undefined : directoryArchive(config.archiveDir)),
    pool,
    config,
    close: () => pool.close(),
  };
}

const JSON_MEDIA_TYPE = /^application\/json\s*(;.*)?$/i;
const TRACEPARENT = /^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/;

function logFailure(problem: Problem, request: IncomingMessage, error?: unknown): void {
  const traceparent = request.headers["traceparent"];
  console.error(
    JSON.stringify({
      time: new Date().toISOString(),
      level: "error",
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

/** What went wrong in a call, as the problem to answer with. */
function problemOf(error: unknown): { problem: Problem; unexpected: boolean } {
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
    return {
      unexpected: false,
      problem: {
        type: "mapping-failed",
        title: "The mapping failed",
        status: 422,
        detail: error.message,
        code: error.code,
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

const UTF8 = new TextDecoder("utf-8", { fatal: true });

/** What a mapping gave: its reference, and the schema it was checked against, if it has one. */
interface RunMappingResponse {
  readonly output: { readonly sha256: string; readonly size: number };
  readonly canonical?: { readonly documentType: string; readonly schemaVersion: number };
}

async function runMapping(app: App, request: IncomingMessage): Promise<RunMappingResponse> {
  const contentType = request.headers["content-type"];
  if (contentType === undefined || !JSON_MEDIA_TYPE.test(contentType)) {
    throw new Refusal({
      type: "unsupported-media-type",
      title: "Unsupported Media Type",
      status: 415,
      detail: "The request must be application/json.",
    });
  }
  const body = await readBody(request, MAX_REQUEST_BYTES);
  let json: unknown;
  try {
    json = JSON.parse(body.toString("utf8"));
  } catch {
    throw new Refusal({
      type: "invalid-request",
      title: "Invalid request",
      status: 400,
      detail: "The request is not valid JSON.",
    });
  }
  const parsed = parseRunMappingRequest(json);
  if (!parsed.ok) {
    throw new Refusal({
      type: "invalid-request",
      title: "Invalid request",
      status: 400,
      detail: "The request does not match the schema of the contract.",
      errors: parsed.errors,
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
  const bytes = await readInput(archive, parsed.value.input.sha256, app.config.maxInputBytes);
  let input: unknown;
  try {
    input = JSON.parse(UTF8.decode(bytes));
  } catch {
    throw new Refusal({
      type: "input-not-json",
      title: "Input is not JSON",
      status: 422,
      detail: "The input file is not a JSON document in UTF-8.",
    });
  }

  const { mapping } = parsed.value;
  const output = await app.pool.run(mapping, input);
  // A mapping that says it gives a canonical document is held to it on every document, here, where
  // the document is in memory already: an invalid one is never written, and no mapping or ERP
  // format after this one reads it (#638).
  const invalid = outputProblem(mapping, output);
  if (invalid !== null) {
    throw new Refusal({
      type: "mapping-failed",
      title: "The mapping failed",
      status: 422,
      detail: canonicalProblemText(invalid),
      code: CANONICAL_INVALID,
      field: invalid.path === "" ? null : invalid.path,
      position: null,
    });
  }
  const stored = await storeOutput(archive, Buffer.from(JSON.stringify(output), "utf8"));
  // Said in the answer: the worker takes no canonical document that was not checked, such as one
  // of a translator of an earlier release during a rolling upgrade.
  const canonical = canonicalSide(mapping);
  if (canonical?.side !== "output") return { output: stored };
  const { documentType, schemaVersion } = canonical;
  return { output: stored, canonical: { documentType, schemaVersion } };
}

function routes(app: App) {
  let inFlight = 0;
  return async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    const path = (request.url ?? "").split("?", 1)[0];
    if (path !== "/v1/mappings/run") {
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
    if (inFlight >= app.config.maxInFlight) {
      sendProblem(response, {
        type: "overloaded",
        title: "Overloaded",
        status: 503,
        detail: "This replica is busy: try again, on another replica if there is one.",
        retryAfter: 1,
      });
      return true;
    }
    inFlight += 1;
    try {
      sendJson(response, 200, await runMapping(app, request));
    } catch (error) {
      const { problem, unexpected } =
        error instanceof Refusal ? { problem: error.problem, unexpected: false } : problemOf(error);
      if (problem.status >= 500) {
        logFailure(problem, request, unexpected ? error : undefined);
      }
      sendProblem(response, problem);
    } finally {
      inFlight -= 1;
    }
    return true;
  };
}

/**
 * The translator's server: `/healthz` and `POST /v1/mappings/run`. Closing the server closes the
 * pool of workers.
 */
export function createServer(app: App = createApp(readConfig())): Server {
  const server = createHealthServer({ service: SERVICE, handle: routes(app) });
  server.once("close", () => void app.close());
  return server;
}
