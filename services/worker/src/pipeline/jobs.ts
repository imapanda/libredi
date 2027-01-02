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
    // The documents of a message that an earlier job left: a job maps for a few seconds, and sends
    // the next with what was made of the first documents (`outputs`) by which mapping versions.
    type: "message.map",
    version: 2,
    payloadSchema: {
      type: "object",
      required: ["documents", "outputs", "mappedWith"],
      properties: {
        documents: { type: "array", minItems: 1, items: sha256 },
        outputs: { type: "array", items: sha256 },
        mappedWith: { type: "array", maxItems: 16, items: { type: "string", maxLength: 300 } },
      },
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

/** `orders.csv` for message `id`: `orders-<id>.csv`; a name without extension gets `-<id>`. */
export function perMessage(name: string, id: string): string {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? `${name}-${id}` : `${name.slice(0, dot)}-${id}${name.slice(dot)}`;
}

/** What a name may break of the contract's `fileName`, in the order it is said. */
const NAME_RULES: readonly (readonly [RegExp, string])[] = [
  [/^$/, "is empty"],
  [/[/\\:*?"<>|]/, 'has a character Windows refuses (/ \\ : * ? " < > |)'],
  [/\p{Cc}/u, "has a control character"],
  [
    /[\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/,
    "has an invisible character, which could make it read as another name",
  ],
  [/^[ .]|[ .]$/, "starts or ends with a space or a dot"],
  [
    /^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[1-9\u00b9\u00b2\u00b3]) *(\..*)?$/i,
    "is a name Windows reserves (CON, NUL, COM1...)",
  ],
];

/**
 * Why a delivery may not have this file name, or undefined when it may: the one rule it breaks
 * first (#654), never the name, which can hold values of the document (#435): it goes into the
 * message's error. The contract decides; a name it refuses for no rule listed here says so.
 */
export function deliveryNameProblem(name: string): string | undefined {
  const because = (rule: string) =>
    `the file name of the delivery ${rule}: change the file names of the flow's format, or its outputName`;
  if (!fitsAFileSystem(name)) {
    return because(
      `is ${Buffer.byteLength(name, "utf8")} bytes of UTF-8, more than ${MAX_DELIVERY_NAME_BYTES}`,
    );
  }
  const broken = NAME_RULES.find(([rule]) => rule.test(name));
  if (broken !== undefined) return because(broken[1]);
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
    return because("is refused by contracts/jobs/transport-deliver.schema.json");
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
