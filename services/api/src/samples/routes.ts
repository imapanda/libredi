import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { type AuditLog, audit } from "../audit/log.ts";
import type { ConfigurationService } from "../configuration/service.ts";
import { SLOW_ROUTE_TIMEOUT_MS } from "../limits.ts";
import { sendProblem } from "../problem.ts";
import {
  MappingRunInput,
  MappingRunResult,
  SampleLibraryView,
  SampleToValidate,
  SampleValidationResult,
} from "../schemas.ts";
import type { ZodTypeProvider } from "../zod.ts";
import { IdempotentResults } from "./idempotency.ts";
import { decodeSample, MAX_SAMPLE_BYTES } from "./validate.ts";
import { SampleLibraryUnusable, type SampleValidator } from "./validator.ts";

const EnvironmentParams = z.strictObject({
  environment: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
});
const IdempotencyHeaders = z.looseObject({
  "idempotency-key": z
    .string()
    .regex(/^[A-Za-z0-9._:-]{1,255}$/)
    .optional(),
});

/** A token past its rate on a route that takes a worker (429). */
class TooMany extends Error {
  override readonly name = "TooMany";
  readonly statusCode = 429;
}

/** Samples one token may validate per minute. */
export const SAMPLES_PER_MINUTE = 10;

/**
 * Mapping runs one token may ask for per minute (#469): each takes a worker of the pool that also
 * runs the fixtures of promotions.
 */
export const RUNS_PER_MINUTE = 10;

const RunParams = z.strictObject({
  environment: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  id: z.string(),
  version: z.string().regex(/^[1-9][0-9]{0,8}$/),
});

/** Times a call may be made with one key for one count: as many as the client makes it. */
const TRIES_COUNTED_ONCE = 3;
/** Keys remembered by a replica: past them, the oldest is counted again. */
const KEYS_REMEMBERED = 1_000;

/**
 * Counts the calls of a token against its limit, once for the tries of one call: those that come with
 * the same Idempotency-Key, as the client of the api makes them when it was refused for a moment
 * (packages/api-client/src/retry.ts). A few only: a key sent on and on is counted again. And only once
 * the limit has let the first through: a call that it refused has no try that passes without it.
 */
export class CallCounter {
  readonly #tries = new Map<string, number>();

  /** Whether this call is to be counted. */
  counts(token: string, key: string | undefined): boolean {
    if (key === undefined) return true;
    const id = `${token} ${key}`;
    const tries = this.#tries.get(id) ?? 0;
    this.#tries.delete(id); // the last seen goes last
    this.#tries.set(id, tries + 1 === TRIES_COUNTED_ONCE ? 0 : tries + 1);
    if (this.#tries.size > KEYS_REMEMBERED) {
      this.#tries.delete(this.#tries.keys().next().value as string);
    }
    return tries === 0;
  }

  /** The call that was counted was refused by the limit: its next try asks the limit again. */
  refused(token: string, key: string | undefined): void {
    this.#tries.delete(`${token} ${key}`);
  }
}

/**
 * Trying things in test (#141): validating a sample file, running a mapping version on an input.
 * Operators; a test environment only, nothing is written anywhere; each in the audit log with
 * counts, never the content.
 */
export function registerSampleRoutes(
  app: FastifyInstance,
  config: ConfigurationService,
  validator: SampleValidator,
  log: AuditLog,
  results: IdempotentResults = new IdempotentResults(),
): void {
  const api = app.withTypeProvider<ZodTypeProvider>();
  const library = validator.library;
  const directoryOf = (view: { directory: { agency: string; version: string; release: string } }) =>
    `${view.directory.version}.${view.directory.release} (${view.directory.agency})`;
  // A validation takes a worker for up to seconds: ten a minute per token is plenty to try files.
  const perToken = app.createRateLimit({
    max: SAMPLES_PER_MINUTE,
    timeWindow: 60_000,
    keyGenerator: (request) => `samples:${request.token?.id ?? ""}`,
  });
  const runsPerToken = app.createRateLimit({
    max: RUNS_PER_MINUTE,
    timeWindow: 60_000,
    keyGenerator: (request) => `runs:${request.token?.id ?? ""}`,
  });
  const counter = new CallCounter();
  const countedOnce = async (
    request: FastifyRequest,
    limit: ReturnType<typeof app.createRateLimit>,
  ) => {
    const key = request.headers["idempotency-key"]?.toString();
    const token = request.token?.id ?? "";
    if (!counter.counts(token, key)) return { isAllowed: true as const };
    const limited = await limit(request);
    if (!limited.isAllowed && limited.isExceeded) counter.refused(token, key);
    return limited;
  };
  const testOnly = (environment: string) => !config.environment(environment).isProduction;

  // What a sample can be checked against: the console offers the overrides by name.
  api.get(
    "/environments/:environment/samples/library",
    {
      config: { access: "operator" },
      schema: { params: EnvironmentParams, response: { 200: SampleLibraryView } },
    },
    async (request, reply) => {
      if (!testOnly(request.params.environment)) {
        return sendProblem(request, reply, 409, {
          detail: "Samples are validated in a test environment only.",
        });
      }
      if (library.problem !== undefined) throw new SampleLibraryUnusable(library.problem);
      const directory = (view: {
        directory: { agency: string; version: string; release: string };
      }) => `${view.directory.version}.${view.directory.release} (${view.directory.agency})`;
      return {
        registries: library.registries.map(directory),
        overrides: [...library.overrides].map(([name, overrides]) => ({
          name,
          directory: directory(overrides),
          description: descriptionOf(overrides),
        })),
      };
    },
  );

  api.post(
    "/environments/:environment/samples/validate",
    {
      config: { access: "operator", assistant: true },
      // The base64 of a sample of MAX_SAMPLE_BYTES, and the rest of the request.
      bodyLimit: Math.ceil(MAX_SAMPLE_BYTES / 3) * 4 + 64 * 1024,
      schema: {
        params: EnvironmentParams,
        headers: IdempotencyHeaders,
        body: SampleToValidate,
        response: { 200: SampleValidationResult },
      },
    },
    async (request, reply) => {
      const { environment } = request.params;
      if (!testOnly(environment)) {
        return sendProblem(request, reply, 409, {
          detail: "Samples are validated in a test environment only.",
        });
      }
      const key = request.headers["idempotency-key"];
      const done = await results.run(
        `${request.token?.id}:validateSample`,
        key,
        { environment, body: request.body },
        async () => {
          // A replay answers from the first result: it neither counts nor waits for the worker.
          const limited = await countedOnce(request, perToken);
          if (!limited.isAllowed && limited.isExceeded) {
            reply.header("retry-after", String(limited.ttlInSeconds));
            throw new TooMany(
              `A token may validate ${SAMPLES_PER_MINUTE} samples a minute. Retry in ${limited.ttlInSeconds} seconds.`,
            );
          }
          const bytes = decodeSample(request.body.content);
          const overrides = request.body.overrides ?? [];
          const report = await validator.validate(bytes, overrides);
          const registries = library.registries.map(directoryOf);
          await audit(log, request, {
            action: "sample.validate",
            environment,
            targetType: "sample",
            targetId: `${bytes.byteLength} bytes`,
            details: {
              size: bytes.byteLength,
              valid: report.valid,
              errors: report.errorCount,
              warnings: report.warningCount,
              overrides: [...overrides],
            },
          });
          return {
            valid: report.valid,
            complete: report.complete,
            issueCount: report.issueCount,
            errorCount: report.errorCount,
            warningCount: report.warningCount,
            messageCount: report.messageCount,
            interchangeCount: report.interchangeCount,
            registries: [...registries],
            overrides: [...overrides],
            issues: report.issues.map((issue) => ({
              code: issue.code,
              severity: issue.severity,
              layer: issue.layer,
              message: issue.message,
              hint: issue.hint,
              expected: issue.expected,
              found: issue.found,
              segment: issue.position.segment,
              tag: issue.position.tag,
              element: issue.position.element,
              component: issue.position.component,
              line: issue.line,
              column: issue.column,
              offset: issue.offset,
            })),
          };
        },
      );
      if (done.replayed) reply.header("idempotent-replayed", "true");
      return done.result;
    },
  );

  api.post(
    "/environments/:environment/mappings/:id/versions/:version/run",
    {
      // In the translator, which tries a run again when it does not answer.
      config: { access: "operator", timeoutMs: SLOW_ROUTE_TIMEOUT_MS, assistant: true },
      schema: {
        params: RunParams,
        headers: IdempotencyHeaders,
        body: MappingRunInput,
        response: { 200: MappingRunResult },
      },
    },
    async (request, reply) => {
      const { environment, id, version } = request.params;
      const done = await results.run(
        `${request.token?.id}:runMappingVersion`,
        request.headers["idempotency-key"],
        { environment, id, version, body: request.body },
        async () => {
          // A replay answers from the first result: it neither counts nor takes a worker.
          const limited = await countedOnce(request, runsPerToken);
          if (!limited.isAllowed && limited.isExceeded) {
            reply.header("retry-after", String(limited.ttlInSeconds));
            throw new TooMany(
              `A token may run ${RUNS_PER_MINUTE} mappings a minute. Retry in ${limited.ttlInSeconds} seconds.`,
            );
          }
          const started = performance.now();
          const run = await config.runMapping(environment, id, Number(version), request.body.input);
          const durationMs = Math.round(performance.now() - started);
          await audit(log, request, {
            action: "mapping.run",
            environment,
            targetType: "mapping",
            targetId: id,
            outcome: run.ok ? "success" : "error",
            details: { version: Number(version), ok: run.ok, code: run.ok ? null : run.error.code },
          });
          return run.ok
            ? { ok: true, output: run.output, error: null, durationMs }
            : { ok: false, output: null, error: { ...run.error }, durationMs };
        },
      );
      if (done.replayed) reply.header("idempotent-replayed", "true");
      return done.result;
    },
  );
}

/** The description a document of overrides gives itself, if any. */
function descriptionOf(overrides: object): string | null {
  const value: unknown = (overrides as Record<string, unknown>)["description"];
  return typeof value === "string" ? value : null;
}
