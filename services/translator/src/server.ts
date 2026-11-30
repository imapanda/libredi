import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { type Archive, ArchiveError } from "@libredi/archive";
import type { RegistryView } from "@libredi/edifact";
import {
  buildFlow,
  ConvertError,
  convertInbound,
  convertOutbound,
  type Flow,
  type FlowDefinition,
  FlowError,
} from "@libredi/flows";
import type { MappingPool } from "@libredi/mapping/pool";

/*
 * The translator (ADR 10, contracts/openapi/translator.yaml): a stateless HTTP service that
 * converts files through a flow. The request carries the flow; the files travel by reference, as
 * addresses of the content-addressed archive. Everything it needs besides (the archive, the
 * registries, the worker pool of the mappings) is given to createServer, so that a test runs it in
 * memory.
 */

export const SERVICE = "translator";

export interface TranslatorOptions {
  /** Where the files are. Without it, conversions answer 503 and /healthz still answers. */
  readonly archive?: Archive;
  readonly registries?: readonly RegistryView[];
  /** The sandbox of the mappings. Required with an archive. */
  readonly pool?: MappingPool;
  /** Largest request body, in bytes. Default 4 MiB: a request holds a flow, not files. */
  readonly maxBodyBytes?: number;
}

/** Name of the EDIFACT file an outbound conversion writes. */
const INTERCHANGE_NAME = "interchange.edi";
const SHA256 = /^[0-9a-f]{64}$/;
const PREPARED_AT = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}$/;

/** A refusal, written as a Problem document (RFC 9457). */
class HttpProblem extends Error {
  readonly status: number;
  readonly stage: string | undefined;

  constructor(status: number, detail: string, stage?: string) {
    super(detail);
    this.status = status;
    this.stage = stage;
  }
}

const TITLES: Readonly<Record<number, string>> = {
  400: "Bad request",
  404: "Not found",
  405: "Method not allowed",
  413: "Request too large",
  422: "The conversion cannot be done",
  500: "Internal error",
  503: "Unavailable",
};

function send(
  response: ServerResponse,
  status: number,
  body: unknown,
  type = "application/json",
): void {
  const text = JSON.stringify(body);
  response.writeHead(status, { "content-type": type, "content-length": Buffer.byteLength(text) });
  response.end(text);
}

function problem(response: ServerResponse, error: HttpProblem): void {
  send(
    response,
    error.status,
    {
      type: "about:blank",
      title: TITLES[error.status] ?? "Error",
      status: error.status,
      detail: error.message,
      ...(error.stage === undefined ? {} : { stage: error.stage }),
    },
    "application/problem+json",
  );
}

async function readBody(request: IncomingMessage, limit: number): Promise<unknown> {
  const declared = Number(request.headers["content-length"] ?? 0);
  if (declared > limit) throw new HttpProblem(413, `the request is larger than ${limit} bytes`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpProblem(413, `the request is larger than ${limit} bytes`);
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpProblem(400, "the request body is not JSON");
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max;

interface ConversionRequest {
  readonly flow: FlowDefinition;
  readonly mappings: readonly { name: string; document: unknown }[];
  readonly format: { name: string; document: unknown };
  readonly input: readonly { name: string; sha256: string }[];
  readonly reference?: string;
  readonly preparedAt?: string;
}

/** The request, as ConversionRequest of the contract says; a 400 that says what is wrong otherwise. */
function checkRequest(body: unknown): ConversionRequest {
  const bad = (what: string) => new HttpProblem(400, what);
  if (!isObject(body)) throw bad("the request is a ConversionRequest object");
  const named = (value: unknown, where: string) => {
    if (!isObject(value) || !isText(value["name"], 255) || !isObject(value["document"])) {
      throw bad(`${where} must be { name, document } with a document object`);
    }
  };
  const flow = body["flow"];
  if (!isObject(flow) || !isText(flow["name"], 1000))
    throw bad("flow must be an object with a name");
  const mappings = body["mappings"];
  if (!Array.isArray(mappings) || mappings.length === 0 || mappings.length > 8) {
    throw bad("mappings must be a list of 1 to 8 mapping documents");
  }
  for (const [i, m] of mappings.entries()) named(m, `mappings[${i}]`);
  named(body["format"], "format");
  const input = body["input"];
  if (!Array.isArray(input) || input.length === 0 || input.length > 16) {
    throw bad("input must be a list of 1 to 16 file references");
  }
  input.forEach((file, i) => {
    if (
      !isObject(file) ||
      !isText(file["name"], 255) ||
      typeof file["sha256"] !== "string" ||
      !SHA256.test(file["sha256"])
    ) {
      throw bad(`input[${i}] must be { name, sha256 } with a SHA-256 address`);
    }
  });
  if (body["reference"] !== undefined && !isText(body["reference"], 14)) {
    throw bad("reference must be 1 to 14 characters");
  }
  if (
    body["preparedAt"] !== undefined &&
    (typeof body["preparedAt"] !== "string" || !PREPARED_AT.test(body["preparedAt"]))
  ) {
    throw bad("preparedAt must be a date and time such as 2030-10-15T08:30");
  }
  const known = new Set(["flow", "mappings", "format", "input", "reference", "preparedAt"]);
  const extra = Object.keys(body).find((key) => !known.has(key));
  if (extra !== undefined) throw bad(`${extra} is not a property of a ConversionRequest`);
  return body as unknown as ConversionRequest;
}

async function readInput(archive: Archive, sha256: string, name: string): Promise<Uint8Array> {
  try {
    return await archive.get(sha256);
  } catch (error) {
    if (error instanceof ArchiveError && (error.code === "NOT_FOUND" || error.code === "CORRUPT")) {
      throw new HttpProblem(422, `${name}: ${error.message}`, "input");
    }
    if (error instanceof ArchiveError) throw new HttpProblem(503, error.message);
    throw error;
  }
}

/** The names of the files an ERP format reads or writes. */
const formatFiles = (flow: Flow): string[] =>
  "files" in flow.format ? flow.format.files.map((file) => file.name) : [flow.outputName];

async function convert(options: TranslatorOptions, body: unknown): Promise<unknown> {
  const { archive, pool } = options;
  if (archive === undefined || pool === undefined) {
    throw new HttpProblem(503, "the translator has no archive configured: it cannot read files");
  }
  const request = checkRequest(body);
  let flow: Flow;
  try {
    flow = buildFlow(request.flow, request.mappings, request.format);
  } catch (error) {
    if (error instanceof FlowError) throw new HttpProblem(422, error.message, "flow");
    throw error;
  }
  const registries = options.registries ?? [];
  let outputs: { name: string; bytes: Uint8Array }[];
  try {
    if (flow.direction === "inbound") {
      if (request.input.length !== 1) {
        throw new HttpProblem(
          422,
          `an inbound flow converts one EDIFACT file, not ${request.input.length}`,
          "input",
        );
      }
      const [file] = request.input as [{ name: string; sha256: string }];
      outputs = await convertInbound(
        flow,
        await readInput(archive, file.sha256, file.name),
        registries,
        pool,
      );
    } else {
      if (request.reference === undefined || request.preparedAt === undefined) {
        throw new HttpProblem(400, "an outbound conversion needs reference and preparedAt");
      }
      const names = formatFiles(flow);
      if (request.input.length !== names.length) {
        throw new HttpProblem(
          422,
          `the format has ${names.length} files (${names.join(", ")}), not ${request.input.length}`,
          "input",
        );
      }
      const files: Record<string, Uint8Array> = {};
      for (const file of request.input) {
        const name = names.length === 1 ? (names[0] as string) : file.name;
        if (!names.includes(name) || Object.hasOwn(files, name)) {
          throw new HttpProblem(
            422,
            `${file.name} is not a file of the format, or is given twice: expected ${names.join(", ")}`,
            "input",
          );
        }
        files[name] = await readInput(archive, file.sha256, file.name);
      }
      const bytes = await convertOutbound(flow, files, registries, pool, {
        reference: request.reference,
        preparedAt: request.preparedAt,
      });
      outputs = [{ name: INTERCHANGE_NAME, bytes }];
    }
  } catch (error) {
    if (error instanceof ConvertError) throw new HttpProblem(422, error.message, error.stage);
    throw error;
  }
  const files = [];
  for (const output of outputs) {
    try {
      const stored = await archive.put(output.bytes);
      files.push({ name: output.name, sha256: stored.sha256, size: stored.size });
    } catch (error) {
      if (error instanceof ArchiveError) throw new HttpProblem(503, error.message);
      throw error;
    }
  }
  return { files };
}

export function createServer(options: TranslatorOptions = {}): Server {
  const limit = options.maxBodyBytes ?? 4 * 1024 * 1024;
  return createHttpServer((request, response) => {
    const path = (request.url ?? "/").split("?")[0];
    const handle = async () => {
      if (path === "/healthz" && request.method === "GET") {
        send(response, 200, { status: "ok", service: SERVICE });
        return;
      }
      if (path === "/v1/conversions") {
        if (request.method !== "POST") throw new HttpProblem(405, "use POST");
        send(response, 200, await convert(options, await readBody(request, limit)));
        return;
      }
      throw new HttpProblem(404, `no route ${request.method} ${path}`);
    };
    handle().catch((error: unknown) => {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      if (error instanceof HttpProblem) {
        problem(response, error);
        return;
      }
      process.stderr.write(
        `translator: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
      );
      problem(
        response,
        new HttpProblem(500, "an unexpected error stopped the conversion; it may be retried"),
      );
    });
  });
}
