import { JobTypes } from "@libredi/queue";
import transportResult from "../../../../contracts/jobs/transport-result.schema.json" with {
  type: "json",
};

/*
 * The jobs of the pipeline. Each names the message by the `messageId` of its envelope and carries
 * only references to the archive. Their payload schemas are here until they move to
 * contracts/jobs with the merge of the data model; `transport.deliver` follows the schema of the
 * connectors (#311).
 */

/** The queue of the steps of the worker. */
export const MESSAGES_QUEUE = "messages";
/** The queue the connectors read their deliveries from (#311). */
export const DELIVER_QUEUE = "connectors_deliver";
/** The queue the worker reads what others tell it: the results of deliveries. */
export const EVENTS_QUEUE = "worker_events";

const sha256 = { type: "string", pattern: "^[0-9a-f]{64}$" } as const;

export const pipelineJobs = new JobTypes([
  {
    type: "message.parse",
    version: 1,
    payloadSchema: {
      type: "object",
      required: ["fileSha256"],
      properties: { fileSha256: sha256 },
      additionalProperties: false,
    },
  },
  {
    type: "message.map",
    version: 1,
    payloadSchema: {
      type: "object",
      required: ["documents"],
      properties: { documents: { type: "array", minItems: 1, items: sha256 } },
      additionalProperties: false,
    },
  },
  {
    // A CONTRL received from a partner, to match with what was sent (#50).
    type: "contrl.receive",
    version: 1,
    payloadSchema: {
      type: "object",
      required: ["fileSha256"],
      properties: { fileSha256: sha256 },
      additionalProperties: false,
    },
  },
  {
    type: "message.render",
    version: 1,
    payloadSchema: {
      type: "object",
      required: ["outputs"],
      properties: {
        outputs: { type: "array", minItems: 1, items: sha256 },
        // The mapping versions that made the outputs (ids of api.mapping_versions), recorded with
        // them (#452). A job sent before they were given has none.
        mappingVersionIds: {
          type: "array",
          maxItems: 16,
          items: { type: "string", pattern: "^[1-9][0-9]{0,18}$" },
        },
      },
      additionalProperties: false,
    },
  },
]);

export const deliverJobs = new JobTypes([
  {
    type: "transport.deliver",
    version: 1,
    payloadSchema: {
      type: "object",
      required: ["endpoint", "fileName", "archiveSha256"],
      properties: {
        endpoint: { type: "string", pattern: "^[a-z0-9][a-z0-9._-]{0,62}$" },
        fileName: {
          type: "string",
          minLength: 1,
          maxLength: 255,
          pattern: "^[^/\\\\\\u0000-\\u001f\\u007f]+$",
        },
        archiveSha256: sha256,
        contentType: { type: "string" },
      },
      additionalProperties: false,
    },
  },
]);

/** What the connectors say of a delivery (contracts/jobs/transport-result.schema.json). */
export const eventJobs = new JobTypes([
  {
    type: "transport.result",
    version: 1,
    payloadSchema: transportResult as Record<string, unknown>,
  },
]);

/** The queue of the scheduled jobs of the worker: worker.run_due_schedules sends to it (#420). */
export const SCHEDULES_QUEUE = "worker_schedules";

/**
 * The jobs of worker.schedules (packages/db, 0007 and 0016). `alerts.sweep` finds the messages of
 * its environment that alert and sends their alerts; `scheduledFor` is the moment of its period.
 */
export const scheduleJobs = new JobTypes([
  {
    type: "alerts.sweep",
    version: 1,
    messageId: "none",
    payloadSchema: {
      type: "object",
      properties: { scheduledFor: { type: "string", format: "date-time" } },
      additionalProperties: false,
    },
  },
]);

/**
 * The queue of retention (#456, packages/db 0021): its sweeps wait behind no alert, and no alert
 * behind them.
 */
export const RETENTION_QUEUE = "worker_retention";

/**
 * `retention.sweep` applies the retention policy to its environment, a bounded part each job:
 * from worker.schedules every hour (`scheduledFor`), then as follow-ups while more is due
 * (`continuation`, their number).
 */
export const retentionJobs = new JobTypes([
  {
    type: "retention.sweep",
    version: 1,
    messageId: "none",
    payloadSchema: {
      type: "object",
      properties: {
        scheduledFor: { type: "string", format: "date-time" },
        continuation: { type: "integer", minimum: 1 },
      },
      additionalProperties: false,
    },
  },
]);
