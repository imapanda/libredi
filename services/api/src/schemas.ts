import { z } from "zod";
import { As2Id } from "./configuration/as2-settings.ts";
import { freeText } from "./input.ts";

/**
 * Zod schemas of the components of contracts/openapi/api.yaml. contract.test.ts converts them to
 * JSON Schema and compares them with the contract, so the two cannot drift apart.
 */

export const Health = z.strictObject({
  status: z.literal("ok"),
  service: z.string(),
});

export const CheckResult = z.enum(["ok", "failed"]);

export const Readiness = z.strictObject({
  status: z.enum(["ready", "not_ready"]),
  service: z.string(),
  checks: z.record(z.string(), CheckResult),
});

export const Role = z.enum(["viewer", "operator", "admin"]);

const DateTime = z.iso.datetime();

/**
 * A time a client sends: RFC 3339, in UTC (`Z`) or with the offset of its place (#582). The api
 * answers in UTC ({@link DateTime}).
 */
export const DateTimeInput = z.iso.datetime({ offset: true });

const TokenEnvironments = z
  .array(z.enum(["test", "production"]))
  .min(1)
  .max(2);

export const ApiToken = z.strictObject({
  id: z.string(),
  name: z.string(),
  role: Role,
  environments: TokenEnvironments,
  assistant: z.boolean(),
  createdAt: DateTime,
  expiresAt: DateTime.nullable(),
  revokedAt: DateTime.nullable(),
  retiresAt: DateTime.nullable(),
});

export const ApiTokenList = z.strictObject({ items: z.array(ApiToken) });

export const TokenRotation = z.strictObject({
  graceHours: z.int().min(0).max(168).optional(),
  expiresInDays: z.int().min(1).max(3650).optional(),
});
export const RotatedApiToken = z.strictObject({
  token: ApiToken,
  secret: z.string(),
  retiring: ApiToken,
});

export const NewApiToken = z.strictObject({
  name: z.string().min(1).max(100),
  role: Role,
  expiresInDays: z.int().min(1).max(3650).optional(),
  environments: TokenEnvironments.optional(),
  assistant: z.boolean().optional(),
});

export const CreatedApiToken = z.strictObject({ token: ApiToken, secret: z.string() });

export const Message = z.strictObject({
  id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
  environment: z.string(),
  direction: z.enum(["inbound", "outbound"]),
  partnerId: z.string().nullable(),
  endpointId: z.string().nullable(),
  fileSha256: z.string().regex(/^[0-9a-f]{64}$/),
  fileName: z.string().nullable(),
  size: z.int().min(0),
  state: z.enum([
    "received",
    "duplicate",
    "parsed",
    "validated",
    "mapped",
    "delivered",
    "acknowledged",
    "failed",
  ]),
  duplicateOf: z.string().nullable(),
  replayOf: z.string().nullable(),
  /** The replay that took it over (#686): the newest that did not fail, else the newest. */
  replay: z
    .strictObject({
      id: z.string(),
      state: z.enum([
        "received",
        "duplicate",
        "parsed",
        "validated",
        "mapped",
        "delivered",
        "acknowledged",
        "failed",
      ]),
    })
    .nullable()
    .optional(),
  receivedAt: DateTime,
  /** Why it failed, while it is failed: the code and the worker's sentence (#122's history has more). */
  error: z.strictObject({ code: z.string(), message: z.string() }).nullable(),
});

/** How a failed message is replayed: the mapping versions to run, and why. */
export const MessageReplay = z.strictObject({
  // Left out: the versions the message's flow runs now (#439).
  mappings: z
    .array(z.strictObject({ mappingId: z.string(), version: z.int().min(1) }))
    .min(1)
    .max(10)
    .optional(),
  reason: z.string().max(500).optional(),
  /** Deliver the file again, when it was delivered already or is on its way (#665, #686). */
  deliverAgain: z.boolean().optional(),
  /** The orders of a duplicate are new: somebody looked at them (#680). */
  newOrders: z.boolean().optional(),
  /** The flow that handles a message that had none, when several could (#680). */
  flowId: z.string().optional(),
});

/** Messages replayed at most by one bulk action: the confirmation names each of them. */
export const BULK_REPLAY_LIMIT = 100;

const MessageId = Message.shape.id;

/** How several messages are replayed at once, each as a new message linked to it (#124). */
export const MessageBulkReplay = z.strictObject({
  messageIds: z.array(MessageId).min(1).max(BULK_REPLAY_LIMIT),
  mappings: MessageReplay.shape.mappings,
  reason: MessageReplay.shape.reason,
  /** Those to deliver again: a yes names the messages it is for. */
  deliverAgain: z.array(MessageId).max(BULK_REPLAY_LIMIT).optional(),
});

export const MessageBulkReplayItem = z.strictObject({
  messageId: z.string(),
  outcome: z.enum(["replayed", "already-replayed", "refused"]),
  replayId: z.string().nullable(),
  status: z.int().nullable(),
  code: z.string().nullable().optional(),
  detail: z.string().nullable(),
});

export const MessageBulkReplayResult = z.strictObject({
  replayed: z.int().min(0),
  alreadyReplayed: z.int().min(0),
  refused: z.int().min(0),
  items: z.array(MessageBulkReplayItem),
});

export const ArchivedFile = z.strictObject({
  environment: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  archiveSha256: z.string().regex(/^[0-9a-f]{64}$/),
  size: z.int().min(1),
  receivedAt: DateTimeInput,
  idempotencyKey: z.string().regex(/^[A-Za-z0-9._:-]{1,255}$/),
  endpointId: z.string().min(1).max(64).optional(),
  partnerId: z.string().min(1).max(64).optional(),
  remoteName: z.string().min(1).max(1024).optional(),
});

export const MessageList = z.strictObject({
  items: z.array(Message),
  nextCursor: z.string().nullable(),
});

/** How many messages of an environment, per partner and state, received since a moment. */
export const MessageCounts = z.strictObject({
  environment: z.string(),
  since: DateTime,
  rows: z.array(
    z.strictObject({
      partnerId: z.string().nullable(),
      state: Message.shape.state,
      count: z.int().min(1),
    }),
  ),
});

const MessageState = Message.shape.state;
const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);

/** A problem the worker found in the file, where it is: what the console points at (#122). */
export const MessageErrorIssue = z.strictObject({
  code: z.string(),
  severity: z.enum(["error", "warning"]),
  message: z.string(),
  expected: z.string().nullable(),
  found: z.string().nullable(),
  tag: z.string().nullable(),
  element: z.int().min(1).nullable(),
  component: z.int().min(1).nullable(),
  offset: z.int().min(0),
});

/** Why a message failed, in plain language, with its code. */
const MessageError = z.strictObject({
  code: z.string(),
  message: z.string(),
  issues: z.array(MessageErrorIssue),
  issueCount: z.int().min(0).nullable(),
});

export const MappingVersionRef = z.strictObject({
  versionId: z.string(),
  mappingId: z.string(),
  name: z.string(),
  version: z.int().min(1),
});

export const MessageTransition = z.strictObject({
  from: MessageState,
  to: MessageState,
  at: DateTime,
  component: z.string(),
  flowId: z.string().nullable(),
  mappingVersions: z.array(z.string()),
  mappings: z.array(MappingVersionRef),
  error: z.strictObject({ code: z.string(), message: z.string() }).nullable(),
  shadow: z.literal(true).optional(),
});

export const MessageProcessing = z.strictObject({
  flow: z.strictObject({ id: z.string(), name: z.string().nullable() }).nullable(),
  mappings: z.array(MappingVersionRef),
  at: DateTime,
});

const ArchivedObject = z.strictObject({ sha256: Sha256, size: z.int().min(0) });

export const MessageDocument = z.strictObject({
  position: z.int().min(1),
  reference: z.string().nullable(),
  messageType: z.string().nullable(),
  messageVersion: z.string().nullable(),
  edifact: ArchivedObject.nullable(),
  canonical: ArchivedObject.nullable(),
});

export const MessageReceipt = z.strictObject({
  kind: z.enum(["as2-mdn"]),
  messageId: z.string(),
  disposition: z.string(),
  mic: z.string(),
  at: DateTime,
});

export const MessageOutputFile = z.strictObject({
  fileName: z.string(),
  sha256: Sha256,
  size: z.int().min(0),
  deliveredAt: DateTime.nullable(),
  receipt: MessageReceipt.nullable(),
});

export const MessageOutput = z.strictObject({
  version: z.int().min(1),
  createdAt: DateTime,
  mappings: z.array(MappingVersionRef),
  files: z.array(MessageOutputFile),
});

export const MessageReplayLink = z.strictObject({
  id: z.string(),
  state: MessageState,
  receivedAt: DateTime,
});

export const MessageAcknowledgement = z.strictObject({
  direction: z.enum(["sent", "received"]),
  position: z.int().min(1),
  interchange: z.string(),
  outcome: z.enum(["accepted", "partially_rejected", "rejected", "received"]),
  at: DateTime,
  file: z.strictObject({
    fileName: z.string().nullable(),
    sha256: Sha256,
    size: z.int().min(0),
  }),
  reference: z.string().nullable(),
  deliveredAt: DateTime.nullable(),
  failedAt: DateTime.nullable(),
  error: z.strictObject({ code: z.string(), message: z.string() }).nullable(),
  messageId: z.string().nullable(),
  applied: z.boolean().nullable(),
});

export const MessageAcknowledgements = z.strictObject({
  requested: z.boolean().nullable(),
  awaitedSince: DateTime.nullable(),
  count: z.int().min(0),
  items: z.array(MessageAcknowledgement),
});

export const MessageHistory = z.strictObject({
  error: MessageError.nullable(),
  transitions: z.array(MessageTransition),
  transitionsTruncated: z.boolean(),
  documents: z.array(MessageDocument),
  outputs: z.array(MessageOutput),
  replays: z.array(MessageReplayLink),
  processedWith: MessageProcessing.nullable(),
  replayedWith: z.array(MappingVersionRef).nullable(),
  acknowledgements: MessageAcknowledgements,
});

const EnvironmentKey = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
const JsonObject = z.record(z.string(), z.unknown());
const list = <T extends z.ZodType>(item: T) => z.strictObject({ items: z.array(item) });
/** A list that is read a page at a time when the caller asks for it, and whole otherwise (#702). */
const pagedList = <T extends z.ZodType>(item: T) =>
  z.strictObject({ items: z.array(item), nextCursor: z.string().nullable().optional() });

export const Environment = z.strictObject({
  key: EnvironmentKey,
  name: z.string(),
  isProduction: z.boolean(),
  shadow: z.boolean(),
});
export const EnvironmentList = list(Environment);

export const PartnerIdentifier = z.strictObject({
  scheme: z.enum(["gln", "siret", "duns", "edifact", "x12", "other"]),
  qualifier: z.string().max(4),
  value: z.string().min(1).max(35),
});
export const Partner = z.strictObject({
  id: z.string(),
  environment: z.string(),
  name: z.string(),
  active: z.boolean(),
  identifiers: z.array(PartnerIdentifier),
  createdAt: DateTime,
  updatedAt: DateTime,
});
export const PartnerList = pagedList(Partner);
const PartnerName = z.string().min(1).max(200);
const Identifiers = z.array(PartnerIdentifier).max(50);
export const NewPartner = z.strictObject({
  name: PartnerName,
  identifiers: Identifiers.optional(),
});
/** When what the caller read was last changed: a change made since is refused with 409 (#687). */
const ExpectedUpdatedAt = DateTimeInput.optional();
export const PartnerUpdate = z.strictObject({
  expectedUpdatedAt: ExpectedUpdatedAt,
  name: PartnerName.optional(),
  active: z.boolean().optional(),
  identifiers: Identifiers.optional(),
});

const NumberingPrefix = z.string().regex(/^[A-Z0-9]{0,8}$/);
const NumberingWidth = z.int().min(0).max(14);
const InterchangeNumber = z.int().min(1).max(99_999_999_999_999);
export const InterchangeNumbering = z.strictObject({
  prefix: NumberingPrefix,
  width: NumberingWidth,
  next: z.int().min(1),
  nextReference: z.string().nullable(),
  state: z.enum(["unset", "set", "used"]),
});
export const NewInterchangeNumbering = z.strictObject({
  prefix: NumberingPrefix,
  width: NumberingWidth,
  next: InterchangeNumber.optional(),
});

export const EndpointKind = z.enum([
  "sftp-folder",
  "sftp-remote",
  "ftp-remote",
  "as2",
  "http-webhook",
  "mailbox",
  "local-folder",
]);
export const Endpoint = z.strictObject({
  id: z.string(),
  environment: z.string(),
  partnerId: z.string().nullable(),
  name: z.string(),
  kind: EndpointKind,
  settings: JsonObject,
  enabled: z.boolean(),
  createdAt: DateTime,
  updatedAt: DateTime,
});
export const EndpointList = pagedList(Endpoint);
const Name = z.string().min(1).max(200);
export const NewEndpoint = z.strictObject({
  partnerId: z.string().nullable().optional(),
  name: Name,
  kind: EndpointKind,
  settings: JsonObject.optional(),
  enabled: z.boolean().optional(),
});
export const EndpointUpdate = z.strictObject({
  expectedUpdatedAt: ExpectedUpdatedAt,
  name: Name.optional(),
  partnerId: z.string().nullable().optional(),
  settings: JsonObject.optional(),
  enabled: z.boolean().optional(),
});
export const EndpointSecret = z.strictObject({
  field: z.string(),
  keyId: z.string(),
  updatedAt: DateTime,
});
export const EndpointSecretList = list(EndpointSecret);
export const NewEndpointSecret = z.strictObject({
  value: z
    .string()
    .min(1)
    .max(16_384)
    // What is sealed is the UTF-8 bytes, and what is stored is bounded.
    .refine((value) => Buffer.byteLength(value, "utf8") <= 16_384, {
      message: "The secret is longer than 16384 bytes in UTF-8.",
    }),
});

export const As2Certificate = z.strictObject({
  id: z.string(),
  environment: z.string(),
  as2Id: z.string(),
  ours: z.boolean(),
  state: z.enum(["next", "current", "previous"]),
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  subject: z.string(),
  issuer: z.string(),
  serialNumber: z.string(),
  notBefore: DateTime,
  notAfter: DateTime,
  keyId: z.string().nullable(),
  createdAt: DateTime,
  updatedAt: DateTime,
});
export const As2CertificateList = list(As2Certificate);
export const As2CertificateDetail = As2Certificate.extend({ certificate: z.string() });
export const NewAs2Certificate = z.strictObject({
  as2Id: As2Id,
  certificate: z.string().min(1).max(16_384),
  privateKey: z.string().min(1).max(16_384).optional(),
  passphrase: z.string().min(1).max(1024).optional(),
});

export const Mapping = z.strictObject({
  id: z.string(),
  name: z.string(),
  latestVersion: z.int().nullable(),
  createdAt: DateTime,
});
export const MappingList = pagedList(Mapping);
export const NewMapping = z.strictObject({ name: Name });
export const MappingVersion = z.strictObject({
  mappingId: z.string(),
  version: z.int().min(1),
  status: z.enum(["draft", "promoted", "retired"]),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  document: JsonObject,
  createdAt: DateTime,
  promotedAt: DateTime.nullable(),
});
/** A version as the list gives it: without its document, which can take 5 MiB (#581). */
export const MappingVersionSummary = MappingVersion.omit({ document: true });
export const MappingVersionList = z.strictObject({
  items: z.array(MappingVersionSummary),
  nextCursor: z.string().nullable(),
});
export const NewMappingVersion = z.strictObject({ document: JsonObject });

export const FlowMapping = z.strictObject({ mappingId: z.string(), version: z.int().min(1) });
const Direction = z.enum(["inbound", "outbound"]);
const Syntax = z.enum(["edifact", "x12"]);
const MessageType = z.string().regex(/^[A-Z0-9]{1,6}$/);
const MessageVersion = z.string().min(1).max(17);
const Validation = z.enum(["strict", "lenient"]);
/** As a request gives it: only `strict` is taken (#704). */
const ValidationGiven = Validation.meta({ deprecated: true });
const Acknowledgement = z.enum(["none", "contrl"]);
const Chain = z.array(FlowMapping).max(10);
export const Flow = z.strictObject({
  id: z.string(),
  environment: z.string(),
  partnerId: z.string(),
  name: z.string(),
  direction: Direction,
  syntax: Syntax,
  messageType: MessageType,
  messageVersion: MessageVersion,
  associationCode: z.string(),
  sourceEndpointId: z.string().nullable(),
  destinationEndpointId: z.string().nullable(),
  validation: Validation,
  acknowledgement: Acknowledgement,
  settings: JsonObject,
  enabled: z.boolean(),
  mappings: z.array(FlowMapping),
  createdAt: DateTime,
  updatedAt: DateTime,
});
export const FlowList = pagedList(Flow);
export const NewFlow = z.strictObject({
  partnerId: z.string(),
  name: Name,
  direction: Direction,
  syntax: Syntax.optional(),
  messageType: MessageType,
  messageVersion: MessageVersion,
  associationCode: z.string().max(35).optional(),
  sourceEndpointId: z.string().nullable().optional(),
  destinationEndpointId: z.string().nullable().optional(),
  validation: ValidationGiven.optional(),
  acknowledgement: Acknowledgement.optional(),
  settings: JsonObject.optional(),
  enabled: z.boolean().optional(),
  mappings: Chain,
});
export const FlowUpdate = z.strictObject({
  expectedUpdatedAt: ExpectedUpdatedAt,
  name: Name.optional(),
  sourceEndpointId: z.string().nullable().optional(),
  destinationEndpointId: z.string().nullable().optional(),
  validation: ValidationGiven.optional(),
  acknowledgement: Acknowledgement.optional(),
  settings: JsonObject.optional(),
  enabled: z.boolean().optional(),
  mappings: Chain.optional(),
});

export const FixtureResult = z.strictObject({
  name: z.string(),
  passed: z.boolean(),
  differences: z.array(z.string()),
  error: z.string().nullable(),
});
export const MappingCheck = z.strictObject({
  mappingId: z.string(),
  name: z.string(),
  version: z.int(),
  fixtures: z.array(FixtureResult),
  lowConfidence: z.array(z.string()),
});
const Digest = z.string().regex(/^[0-9a-f]{64}$/);
export const PromotionReport = z.strictObject({
  passed: z.boolean(),
  digest: Digest,
  mappings: z.array(MappingCheck),
  problems: z.array(z.string()),
  warnings: z.array(z.string()),
});
/** The promotion of what a report said, and of nothing else: its digest (#687). */
export const PromotionRequest = z.strictObject({ reviewed: Digest });
export const PromotionResult = z.strictObject({ flow: Flow, report: PromotionReport });

const Minutes = z.int().min(1).max(10080).nullable();

/** The name of an outbound endpoint of the connectors, as `transport.deliver` takes it. */
const AlertEndpoint = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,62}$/);
export const AlertChannelView = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("email"), to: z.array(z.string()), endpoint: z.string() }),
  z.strictObject({ type: z.literal("webhook"), url: z.string(), endpoint: z.string() }),
]);
export const AlertChannelInput = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("email"),
    to: z.array(z.string().max(254)).min(1).max(20),
    endpoint: AlertEndpoint,
  }),
  z.strictObject({
    type: z.literal("webhook"),
    url: z.string().max(2000),
    endpoint: AlertEndpoint,
  }),
]);
export const AlertSettingsView = z.strictObject({
  environment: z.enum(["test", "production"]),
  failed: z.boolean(),
  stuckAfterMinutes: Minutes,
  acknowledgementWithinMinutes: Minutes,
  consoleUrl: z.string(),
  channels: z.array(AlertChannelView),
  /** When they were saved; null: never, the defaults, and the worker alerts from its file. */
  savedAt: DateTime.nullable(),
});
export const AlertSettingsUpdate = z.strictObject({
  /** The `savedAt` the caller read, null when none was saved (#687). */
  expectedSavedAt: DateTimeInput.nullable().optional(),
  failed: z.boolean(),
  stuckAfterMinutes: Minutes,
  acknowledgementWithinMinutes: Minutes,
  consoleUrl: z.string().max(2000),
  channels: z.array(AlertChannelInput).max(10),
});
export const AlertTestResult = z.strictObject({
  id: z.string().regex(/^[0-9a-f]{64}$/),
  channels: z.int().min(1),
});
export const AlertIncidentKind = z.enum([
  "failed",
  "stuck",
  "missing-acknowledgement",
  "acknowledgement-not-delivered",
]);
export const AlertAcknowledgement = z.strictObject({
  at: DateTime,
  tokenId: z.string(),
  note: z.string().nullable(),
});
export const AlertIncident = z.strictObject({
  incident: z.string().regex(/^[0-9a-f]{64}$/),
  kind: AlertIncidentKind,
  messageId: z.string(),
  fileName: z.string().nullable(),
  partner: z.string().nullable(),
  state: z.string(),
  since: DateTime,
  error: z.strictObject({ code: z.string(), message: z.string() }).nullable(),
  acknowledged: AlertAcknowledgement.nullable(),
});
export const AlertIncidentList = z.strictObject({
  items: z.array(AlertIncident),
  /** More incidents than listed: past `limit`, or past the messages one listing reads. */
  truncated: z.boolean(),
});
export const AlertAcknowledge = z.strictObject({ note: z.string().max(500).optional() });
const UsageCounters = {
  received: z.int().min(0),
  duplicates: z.int().min(0),
  delivered: z.int().min(0),
  failed: z.int().min(0),
  archivedBytes: z.int().min(0),
  translationMs: z.int().min(0),
  translations: z.int().min(0),
};
export const UsageRow = z.strictObject({
  day: z.string(),
  environment: z.string(),
  direction: z.enum(["inbound", "outbound"]),
  ...UsageCounters,
});
export const UsageReport = z.strictObject({
  from: z.string(),
  to: z.string(),
  rows: z.array(UsageRow),
  totals: z.strictObject(UsageCounters),
});

export const EndpointTestStep = z.strictObject({
  step: z.enum(["dns", "tcp", "tls", "ssh-host-key", "authentication", "list", "write"]),
  ok: z.boolean(),
  durationMs: z.int().min(0),
  code: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]{0,63}$/)
    .optional(),
  message: z.string().max(300).optional(),
  certificateNotAfter: DateTime.optional(),
  daysLeft: z.int().optional(),
  hostKeyFingerprint: z.string().optional(),
  fileCount: z.int().min(0).optional(),
});
export const EndpointTestResult = z.strictObject({
  ok: z.boolean(),
  durationMs: z.int().min(0),
  steps: z.array(EndpointTestStep),
});

// A partner's specification and samples, kept privately in test (#143).
export const SpecificationName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._ -]{0,199}$/);
export const SpecificationKind = z.enum(["specification", "sample"]);
export const SpecificationToIngest = z.strictObject({
  name: SpecificationName,
  kind: SpecificationKind,
  partnerId: z.string().min(1).max(64).optional(),
  // Kept as bytes, whatever its characters; the route refuses what UTF-8 would change.
  content: freeText(z.string().min(1).max(5_600_000)),
  encoding: z.enum(["text", "base64"]).default("text"),
});
export const Specification = z.strictObject({
  id: z.string(),
  environment: z.string(),
  name: z.string(),
  kind: SpecificationKind,
  partnerId: z.string().nullable(),
  size: z.int().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  createdAt: DateTime,
});
export const SpecificationList = z.strictObject({ items: z.array(Specification) });
export const SpecificationContent = z.strictObject({
  specification: Specification,
  encoding: z.enum(["text", "base64"]),
  content: z.string(),
});

export const SampleToValidate = z.strictObject({
  content: z.string().max(1_400_000),
  overrides: z.array(z.string().min(1).max(100)).max(10).optional(),
});
export const SampleIssue = z.strictObject({
  code: z.string(),
  severity: z.enum(["error", "warning"]),
  layer: z.enum(["tokenizer", "envelope", "structure", "element", "code"]),
  message: z.string(),
  hint: z.string(),
  expected: z.string().nullable(),
  found: z.string().nullable(),
  segment: z.int().min(0),
  tag: z.string().nullable(),
  element: z.int().min(1).nullable(),
  component: z.int().min(1).nullable(),
  line: z.int().min(1),
  column: z.int().min(1),
  offset: z.int().min(0),
});
export const SampleValidationResult = z.strictObject({
  valid: z.boolean(),
  complete: z.boolean(),
  issueCount: z.int().min(0),
  errorCount: z.int().min(0),
  warningCount: z.int().min(0),
  messageCount: z.int().min(0),
  interchangeCount: z.int().min(0),
  registries: z.array(z.string()),
  overrides: z.array(z.string()),
  issues: z.array(SampleIssue),
});
export const SampleLibraryView = z.strictObject({
  registries: z.array(z.string()),
  overrides: z.array(
    z.strictObject({
      name: z.string(),
      directory: z.string(),
      description: z.string().nullable(),
    }),
  ),
});
// Read by the mapping and kept nowhere.
export const MappingRunInput = z.strictObject({ input: freeText(z.unknown()) });
export const MappingRunResult = z.strictObject({
  ok: z.boolean(),
  output: JsonObject.nullable(),
  error: z
    .strictObject({
      code: z.string(),
      field: z.string().nullable(),
      message: z.string(),
      limit: z.string().optional(),
    })
    .nullable(),
  durationMs: z.int().min(0),
});

export const AuditAction = z.enum([
  "token.create",
  "token.revoke",
  "token.rotate",
  "partner.create",
  "partner.update",
  "partner.numbering",
  "endpoint.create",
  "endpoint.update",
  "endpoint.test",
  "endpoint-secret.set",
  "endpoint-secret.delete",
  "certificate.add",
  "certificate.promote",
  "certificate.delete",
  "mapping.create",
  "mapping.run",
  "mapping-version.create",
  "flow.create",
  "flow.update",
  "flow.promote",
  "alert-settings.save",
  "alert-settings.test",
  "sample.validate",
  "mcp.call",
  "message.replay",
  "message.resend-acknowledgement",
  "message.receive",
  "message.bulk-replay",
  "alert.acknowledge",
  "message.refused",
  "specification.ingest",
  "specification.read",
  "specification.delete",
]);
export const AuditVia = z.enum(["api", "console", "mcp"]);
export const AuditEntry = z.strictObject({
  id: z.string(),
  at: DateTime,
  tokenId: z.string(),
  tokenName: z.string(),
  role: Role,
  via: AuditVia,
  action: AuditAction,
  environment: z.string().nullable(),
  targetType: z.string(),
  targetId: z.string(),
  outcome: z.enum(["success", "refused", "error"]),
  details: JsonObject,
});
export const AuditList = z.strictObject({
  items: z.array(AuditEntry),
  nextCursor: z.string().nullable(),
});

export const ValidationIssue = z.strictObject({
  location: z.enum(["body", "querystring", "params", "headers"]),
  path: z.string().optional(),
  message: z.string(),
});

export const Problem = z.looseObject({
  type: z.string(),
  title: z.string(),
  status: z.int().min(400).max(599),
  detail: z.string().optional(),
  instance: z.string().optional(),
  requestId: z.string().optional(),
  code: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]*$/)
    .optional(),
  errors: z.array(ValidationIssue).optional(),
  promotion: PromotionReport.optional(),
});

export type Problem = z.infer<typeof Problem>;
export type ValidationIssue = z.infer<typeof ValidationIssue>;

/** Components checked against the contract, by their name in `components.schemas`. */
export const COMPONENTS = {
  Health,
  Readiness,
  Problem,
  Role,
  ApiToken,
  ApiTokenList,
  NewApiToken,
  CreatedApiToken,
  TokenRotation,
  RotatedApiToken,
  Message,
  MessageList,
  MessageCounts,
  MessageErrorIssue,
  MessageTransition,
  MessageDocument,
  MessageOutputFile,
  MessageOutput,
  MessageAcknowledgement,
  MessageAcknowledgements,
  MessageReplayLink,
  MessageHistory,
  MessageBulkReplay,
  MessageBulkReplayItem,
  MessageBulkReplayResult,
  ArchivedFile,
  Environment,
  EnvironmentList,
  PartnerIdentifier,
  Partner,
  PartnerList,
  NewPartner,
  PartnerUpdate,
  InterchangeNumbering,
  NewInterchangeNumbering,
  EndpointKind,
  Endpoint,
  EndpointList,
  NewEndpoint,
  EndpointUpdate,
  EndpointSecret,
  EndpointSecretList,
  NewEndpointSecret,
  Mapping,
  MappingList,
  NewMapping,
  MappingVersion,
  MappingVersionSummary,
  MappingVersionList,
  NewMappingVersion,
  FlowMapping,
  Flow,
  FlowList,
  NewFlow,
  FlowUpdate,
  FixtureResult,
  MappingCheck,
  PromotionReport,
  PromotionRequest,
  PromotionResult,
  AlertChannelView,
  AlertChannelInput,
  AlertSettingsView,
  AlertSettingsUpdate,
  AlertTestResult,
  AlertIncidentKind,
  AlertAcknowledgement,
  AlertIncident,
  AlertIncidentList,
  AlertAcknowledge,
  EndpointTestResult,
  EndpointTestStep,
  SampleToValidate,
  SampleIssue,
  SampleValidationResult,
  SampleLibraryView,
  MappingRunInput,
  MappingRunResult,
  AuditAction,
  AuditVia,
  AuditEntry,
  AuditList,
  UsageRow,
  UsageReport,
} as const;
