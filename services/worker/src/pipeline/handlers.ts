import {
  type Message,
  parseInterchanges,
  readMessage,
  type ValidationIssue,
  validate,
} from "@libredi/edifact";
import {
  FormatError,
  renderCsv,
  renderFixedWidth,
  renderJson,
  renderXml,
} from "@libredi/erp-formats";
import { move, type State } from "@libredi/lifecycle";
import { type Delivery, type Job, PermanentError, type SqlClient, sendJob } from "@libredi/queue";
import { DELIVER_QUEUE, deliverJobs, MESSAGES_QUEUE, pipelineJobs } from "./jobs.ts";
import {
  type Archive,
  type Flows,
  type InboundFlow,
  MappingFailed,
  type MessageStore,
  type OutputFile,
  type StoredMessage,
  type Translator,
} from "./ports.ts";

/*
 * The steps of an inbound message, one job each, as `libredi convert` does them in one go:
 *
 *   message.parse   received -> parsed -> validated   (the EDIFACT engine, the registries of the flow)
 *   message.map     validated -> mapped                (the translator, document by document)
 *   message.render  mapped                             (the ERP files, then transport.deliver)
 *
 * Every step is idempotent: a job delivered again (a retry, or a lease that ended) finds the
 * message past its step and does nothing; the store records a move only from the state it
 * expects. The next job is sent with the client of the job's transaction, so it exists if and
 * only if the step committed (the queue removes the job in the same transaction, fenced by its
 * attempt).
 */

export interface PipelineDependencies {
  readonly store: MessageStore;
  readonly archive: Archive;
  readonly translator: Translator;
  readonly flows: Flows;
  /** The component recorded on each transition. Default "worker". */
  readonly component?: string;
}

const encoder = new TextEncoder();
const json = (value: unknown) => encoder.encode(JSON.stringify(value));
const parsed = async (archive: Archive, sha256: string): Promise<unknown> =>
  JSON.parse(new TextDecoder().decode(await archive.get(sha256)));

/** The messages of a file, those in groups included. */
function messagesOf(bytes: Uint8Array): Message[] {
  return parseInterchanges(bytes).interchanges.flatMap((interchange) =>
    interchange.items.flatMap((item) =>
      item.kind === "message"
        ? [item]
        : item.kind === "group"
          ? item.items.filter((inner): inner is Message => inner.kind === "message")
          : [],
    ),
  );
}

/** The error of a failed message, from the first issues of a validation. */
function validationError(issues: readonly ValidationIssue[], count: number) {
  const [first] = issues;
  const more = count > 1 ? ` (and ${count - 1} more)` : "";
  return {
    code: first?.code ?? "INVALID",
    message: `${first?.message ?? "The file is not valid."}${more}`.slice(0, 2000),
  };
}

export function createPipeline(dependencies: PipelineDependencies) {
  const { store, archive, translator, flows } = dependencies;
  const component = dependencies.component ?? "worker";

  const next = (client: SqlClient, from: Job, type: string, payload: Record<string, unknown>) =>
    sendJob(client, pipelineJobs, MESSAGES_QUEUE, {
      type,
      version: 1,
      messageId: from.messageId,
      environment: from.environment,
      ...(from.correlationId === undefined ? {} : { correlationId: from.correlationId }),
      ...(from.traceparent === undefined ? {} : { traceparent: from.traceparent }),
      enqueuedAt: new Date().toISOString(),
      payload,
    });

  async function load(
    client: SqlClient,
    job: Job,
  ): Promise<{ message: StoredMessage; flow: InboundFlow }> {
    const message = await store.get(client, job.messageId);
    if (message === undefined) throw new PermanentError(`message ${job.messageId} is not known`);
    const flow = await flows.get(message.flowId);
    if (flow === undefined)
      throw new PermanentError(`flow ${message.flowId} of message ${message.id} is not known`);
    return { message, flow };
  }

  /** Moves a message and fails the job if another attempt moved it first. */
  async function moved(
    client: SqlClient,
    id: string,
    from: State,
    to: State,
    details: Parameters<typeof move>[2],
  ) {
    const transition = move(from as never, to as never, details);
    if (!(await store.record(client, id, transition))) {
      throw new Error(`message ${id} is no longer ${from}: another attempt moved it`);
    }
  }

  async function parse(job: Job, client: SqlClient): Promise<void> {
    const { message, flow } = await load(client, job);
    if (message.state !== "received") return; // done already
    const bytes = await archive.get(message.fileSha256);
    const report = validate(bytes, { registries: [...flow.registries] });
    const errors = report.issues.filter((issue) => issue.severity === "error");
    const unreadable = errors.filter(
      (issue) => issue.layer === "tokenizer" || issue.layer === "envelope",
    );
    if (unreadable.length > 0) {
      await moved(client, message.id, "received", "failed", {
        component,
        error: validationError(unreadable, unreadable.length),
      });
      return;
    }
    await moved(client, message.id, "received", "parsed", { component });
    if (!report.valid) {
      await moved(client, message.id, "parsed", "failed", {
        component,
        error: validationError(errors, report.errorCount),
      });
      return;
    }
    const expected = `${flow.message.type} ${flow.message.version}.${flow.message.release} (${flow.message.agency})`;
    const documents: string[] = [];
    for (const unit of messagesOf(bytes)) {
      const id = [1, 2, 3, 4].map((c) => unit.unh.text(2, c) ?? "");
      const found = `${id[0]} ${id[1]}.${id[2]} (${id[3]})`;
      if (found !== expected) {
        await moved(client, message.id, "parsed", "failed", {
          component,
          error: {
            code: "UNEXPECTED_MESSAGE",
            message: `Message ${unit.unh.text(1) ?? "?"} is ${found}; the flow reads ${expected}.`,
          },
        });
        return;
      }
      documents.push(await archive.put(json(readMessage(unit, [...flow.registries]))));
    }
    await moved(client, message.id, "parsed", "validated", { component });
    await next(client, job, "message.map", { documents });
  }

  async function map(job: Job, client: SqlClient): Promise<void> {
    const { message, flow } = await load(client, job);
    if (message.state !== "validated") return;
    const outputs: string[] = [];
    for (const document of job.payload["documents"] as string[]) {
      let current = document;
      for (const mapping of flow.mappings) {
        try {
          current = await translator.runMapping(mapping, current);
        } catch (error) {
          if (!(error instanceof MappingFailed)) throw error; // retried
          const field = error.field === null ? "" : ` in ${error.field}`;
          await moved(client, message.id, "validated", "failed", {
            component,
            error: {
              code: error.code,
              message: `The mapping "${mapping.name}" failed${field}: ${error.message}`.slice(
                0,
                2000,
              ),
            },
          });
          return;
        }
      }
      outputs.push(current);
    }
    await moved(client, message.id, "validated", "mapped", {
      component,
      configuration: {
        flowId: flow.id,
        mappingVersionIds: flow.mappings.map((m) => `${m.name}@${m.version}`),
      },
    });
    await next(client, job, "message.render", { outputs });
  }

  async function render(job: Job, client: SqlClient): Promise<void> {
    const { message, flow } = await load(client, job);
    if (message.state !== "mapped" || message.outputs !== undefined) return;
    const documents = (await Promise.all(
      (job.payload["outputs"] as string[]).map((sha) => parsed(archive, sha)),
    )) as Record<string, unknown>[];
    let files: { name: string; bytes: Uint8Array }[];
    try {
      const { format } = flow;
      files =
        format.format === "csv"
          ? renderCsv(format, documents)
          : format.format === "fixed-width"
            ? renderFixedWidth(format, documents)
            : format.format === "json"
              ? [{ name: flow.outputName, bytes: renderJson(format, documents) }]
              : [{ name: flow.outputName, bytes: renderXml(format, documents) }];
    } catch (error) {
      if (!(error instanceof FormatError)) throw error;
      // The ERP format refuses what the mapping gave: a fault of the configuration, not of the
      // partner. The message stays mapped; the job goes to the dead-letter queue to be redriven.
      throw new PermanentError(`The ERP file cannot be written: ${error.message}`);
    }
    const outputs: OutputFile[] = [];
    for (const file of files)
      outputs.push({ name: file.name, sha256: await archive.put(file.bytes) });
    if (!(await store.setOutputs(client, message.id, outputs))) return;
    for (const output of outputs) {
      await sendJob(client, deliverJobs, DELIVER_QUEUE, {
        type: "transport.deliver",
        version: 1,
        messageId: job.messageId,
        environment: job.environment,
        ...(job.correlationId === undefined ? {} : { correlationId: job.correlationId }),
        ...(job.traceparent === undefined ? {} : { traceparent: job.traceparent }),
        enqueuedAt: new Date().toISOString(),
        payload: { endpoint: flow.endpoint, fileName: output.name, archiveSha256: output.sha256 },
      });
    }
  }

  const steps: Record<string, (job: Job, client: SqlClient) => Promise<void>> = {
    "message.parse": parse,
    "message.map": map,
    "message.render": render,
  };

  /** The handler of the messages queue, for `consume` of @libredi/queue. */
  return async (job: Job, client: SqlClient, _delivery: Delivery): Promise<void> => {
    const step = steps[job.type];
    if (step === undefined) throw new PermanentError(`the worker has no step for ${job.type}`);
    await step(job, client);
  };
}
