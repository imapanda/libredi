import Ajv2020, { type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import envelopeSchema from "../../../contracts/jobs/job-envelope.schema.json" with { type: "json" };

/** A job as it travels in a queue: the envelope of contracts/jobs, and the payload of its type. */
export interface Job<P extends Record<string, unknown> = Record<string, unknown>> {
  readonly type: string;
  readonly version: number;
  readonly messageId: string;
  readonly correlationId?: string;
  readonly environment: "test" | "production";
  readonly enqueuedAt: string;
  readonly traceparent?: string;
  readonly payload: P;
}

/** A job type: its name and version, and the JSON Schema of its payload (2020-12). */
export interface JobType {
  readonly type: string;
  readonly version: number;
  readonly payloadSchema: Record<string, unknown>;
}

/** A job that does not follow the envelope or the schema of its type. It is never retried. */
export class InvalidJobError extends Error {
  override readonly name = "InvalidJobError";
  readonly problems: readonly string[];

  constructor(message: string, problems: readonly string[] = []) {
    super(problems.length === 0 ? message : `${message}: ${problems.join("; ")}`);
    this.problems = problems;
  }
}

const describe = (errors: readonly ErrorObject[] | null | undefined): string[] =>
  (errors ?? []).slice(0, 5).map((e) => `${e.instancePath || "/"} ${e.message ?? "is not valid"}`);

/**
 * The job types a service knows, each checked against its schema. A job is valid when its envelope
 * follows contracts/jobs/job-envelope.schema.json and its payload the schema of its type and
 * version; a type or version that is not registered is refused.
 */
export class JobTypes {
  readonly #ajv: Ajv2020;
  readonly #envelope: ValidateFunction;
  readonly #payloads = new Map<string, ValidateFunction>();

  constructor(types: readonly JobType[] = []) {
    this.#ajv = new Ajv2020({ strict: true, allErrors: true });
    addFormats(this.#ajv);
    this.#envelope = this.#ajv.compile(envelopeSchema);
    for (const type of types) this.register(type);
  }

  register(type: JobType): this {
    const key = `${type.type}@${type.version}`;
    if (this.#payloads.has(key)) {
      throw new Error(`job type ${type.type} version ${type.version} is registered twice`);
    }
    this.#payloads.set(key, this.#ajv.compile(type.payloadSchema));
    return this;
  }

  /** The job, checked; throws an InvalidJobError that says what is wrong. */
  check(value: unknown): Job {
    if (!this.#envelope(value)) {
      throw new InvalidJobError("the job envelope is not valid", describe(this.#envelope.errors));
    }
    const job = value as unknown as Job;
    const payload = this.#payloads.get(`${job.type}@${job.version}`);
    if (payload === undefined) {
      throw new InvalidJobError(`job type ${job.type} version ${job.version} is not known`);
    }
    if (!payload(job.payload)) {
      throw new InvalidJobError(
        `the payload of ${job.type} version ${job.version} is not valid`,
        describe(payload.errors),
      );
    }
    return job;
  }
}
