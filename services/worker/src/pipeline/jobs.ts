import { JobTypes } from "@libredi/queue";
import transportDeliver from "../../../../contracts/jobs/transport-deliver.schema.json" with {
  type: "json",
};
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

/*
 * Whose job it is (#811): the groups of a queue are served in turn, so that one partner's 100,000
 * files, or one slow server, do not hold the others back.
 */

/**
 * The group of a job of MESSAGES_QUEUE: its partner, as the api names it at the intake, or its flow
 * when no partner is known (the api, which does not know the flow yet, names the endpoint then).
 */
export const partnerGroup = (message: {
  readonly environment: string;
  readonly partner?: string;
  readonly flowId: string;
}): string => `${message.environment}/${message.partner ?? `flow/${message.flowId}`}`;

/** The group of a job of DELIVER_QUEUE: its endpoint, as the connectors name it (senderKey). */
export const endpointGroup = (environment: string, endpoint: string): string =>
  `${environment}/${endpoint}`;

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

/**
 * The deliveries the connectors make, checked against the contract itself
 * (contracts/jobs/transport-deliver.schema.json), the one the connectors check them against: a file
 * name partners' systems keep as it is, and a media type (#472).
 */
export const deliverJobs = new JobTypes([
  {
    type: "transport.deliver",
    version: 1,
    payloadSchema: transportDeliver as Record<string, unknown>,
  },
]);

/**
 * The most bytes of UTF-8 a delivered file's name may have (#472): the 255 of most file systems,
 * less what the temporary names a file is written under add (up to 36 bytes). The contract can
 * only count characters; the connectors check the same bound.
 */
export const MAX_DELIVERY_NAME_BYTES = 200;

/** Whether a file name fits MAX_DELIVERY_NAME_BYTES. */
export const fitsAFileSystem = (name: string) =>
  Buffer.byteLength(name, "utf8") <= MAX_DELIVERY_NAME_BYTES;

/**
 * Why a delivery may not have this file name, or undefined when it may: too long, or refused by
 * the contract. The reason names the rule, never the name, which can hold values of the document
 * (#435): it goes into the message's error.
 */
export function deliveryNameProblem(name: string): string | undefined {
  if (!fitsAFileSystem(name)) {
    return `the file name of the delivery is ${Buffer.byteLength(name, "utf8")} bytes of UTF-8, more than ${MAX_DELIVERY_NAME_BYTES}: shorten the file names of the flow's format`;
  }
  try {
    deliverJobs.check({
      type: "transport.deliver",
      version: 1,
      messageId: "00000000-0000-4000-8000-000000000000",
      environment: "test",
      enqueuedAt: new Date(0).toISOString(),
      payload: { endpoint: "check", fileName: name, archiveSha256: "0".repeat(64) },
    });
  } catch {
    return "the file name of the delivery is not one partners' systems keep as it is (contracts/jobs/transport-deliver.schema.json): it has a character Windows refuses (such as a colon), a control or an invisible character, a space or a dot at an end, or is a name Windows reserves; change the file names of the flow's format, or its outputName";
  }
  return undefined;
}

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
