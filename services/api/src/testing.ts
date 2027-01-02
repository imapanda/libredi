import type { AddressInfo } from "node:net";
import { incidentId } from "@libredi/alerts";
import { AlertIncidentService, MemoryAlertMessageSource } from "./alerts/incidents.ts";
import {
  AlertSettingsService,
  MemoryAlertOutbox,
  MemoryAlertSettingsRepository,
} from "./alerts/service.ts";
import { buildApp } from "./app.ts";
import { MemoryAuditLog } from "./audit/log.ts";
import { InMemoryTokenRepository } from "./auth/repository.ts";
import type { Role, TokenEnvironment } from "./auth/roles.ts";
import { TokenService } from "./auth/service.ts";
import { ConfigurationService } from "./configuration/service.ts";
import type { EndpointTester } from "./connectors/endpoint-test.ts";
import { IntakeService } from "./messages/intake.ts";
import { MemoryIntakeArchive, MemoryProcessingQueue } from "./messages/ports.ts";
import {
  MemoryMessageRepository,
  type RecordedHistory,
  type StoredMessage,
} from "./messages/repository.ts";

export { testCertificate } from "./configuration/test-certificate.ts";
export { TEST_TIMEOUT_MS } from "./connectors/endpoint-test.ts";
export { DEFAULT_LIMITS, SLOW_ROUTE_TIMEOUT_MS } from "./limits.ts";

/**
 * The api for the tests of its clients (the MCP server): the real application, in memory, on a
 * free port of this machine, with the stores a test fills as the worker and the connectors would.
 * What a client's test shows of roles, environments and refusals is then what the api does, not
 * what a fake says it does.
 */
export interface TestApi {
  /** Where it listens, such as http://127.0.0.1:41234. */
  readonly base: string;
  readonly audit: MemoryAuditLog;
  readonly configuration: ConfigurationService;
  /** A new token of a role, for test only unless environments are given; its secret. */
  token(role: Role, environments?: readonly TokenEnvironment[], name?: string): Promise<string>;
  /** The same, made for an assistant: what is left to a person is refused to it. */
  assistantToken(role: Role, environments?: readonly TokenEnvironment[]): Promise<string>;
  /** Records a message as the intake did, with its bytes in the archive, and its history. */
  message(
    fields: Partial<StoredMessage> & Pick<StoredMessage, "id">,
    content?: string | Uint8Array,
    history?: RecordedHistory,
  ): Promise<StoredMessage>;
  /** Archives bytes, as the worker does with the documents and the outputs of a message. */
  archive(content: string | Uint8Array): Promise<{ sha256: string; size: number }>;
  /** A failed message the alerts see, or one that stays `parsed`, and the id of its incident. */
  incident(
    messageId: string,
    fields?: {
      environment?: TokenEnvironment;
      fileName?: string;
      error?: string;
      state?: "failed" | "parsed";
      since?: Date;
    },
  ): string;
  /** Takes the test alerts that wait, as the next sweep of the worker would. */
  sweep(): void;
  close(): Promise<void>;
}

const bytesOf = (content: string | Uint8Array): Uint8Array<ArrayBuffer> =>
  new Uint8Array(typeof content === "string" ? Buffer.from(content) : content);

/** A connection test that always passes: the connectors are not there. */
const PASSING: EndpointTester = {
  test: async ({ write }) => ({
    ok: true,
    durationMs: 12,
    steps: [
      { step: "dns", ok: true, durationMs: 2 },
      { step: "list", ok: true, durationMs: 10, fileCount: 3 },
      ...(write ? [{ step: "write" as const, ok: true, durationMs: 4 }] : []),
    ],
  }),
};

export async function startTestApi(
  options: { endpointTester?: EndpointTester } = {},
): Promise<TestApi> {
  const tokens = new TokenService(new InMemoryTokenRepository());
  const audit = new MemoryAuditLog();
  const configuration = new ConfigurationService();
  const messages = new MemoryMessageRepository();
  const archive = new MemoryIntakeArchive();
  const outbox = new MemoryAlertOutbox();
  const alerts = new AlertSettingsService(new MemoryAlertSettingsRepository(), outbox);
  const source = new MemoryAlertMessageSource();
  const app = buildApp({
    tokens,
    audit,
    configuration,
    alerts,
    incidents: new AlertIncidentService(alerts, source),
    intake: new IntakeService({
      messages,
      archive,
      queue: new MemoryProcessingQueue(),
      endpoints: configuration,
    }),
    endpointTester: options.endpointTester ?? PASSING,
    // Every request of a test comes from one address, a minute's worth of them in seconds.
    limits: { requestsPerMinute: 1_000_000, requestsPerMinutePerToken: 1_000_000 },
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.address() as AddressInfo;
  const store = async (content: string | Uint8Array) => {
    const bytes = bytesOf(content);
    return { sha256: (await archive.put(bytes)).sha256, size: bytes.byteLength };
  };
  return {
    base: `http://127.0.0.1:${port}`,
    audit,
    configuration,
    token: async (
      role,
      environments = ["test"],
      name = `${role} of ${environments.join(" and ")}`,
    ) => (await tokens.create({ name, role, environments })).secret,
    assistantToken: async (role, environments = ["test"]) =>
      (await tokens.create({ name: `${role} assistant`, role, environments, assistant: true }))
        .secret,
    async message(fields, content = "UNB+UNOC:3+A+B'", history) {
      const file = await store(content);
      const message: StoredMessage = {
        environment: "test",
        direction: "inbound",
        partnerId: null,
        endpointId: null,
        fileSha256: file.sha256,
        fileName: "orders.edi",
        size: file.size,
        state: "received",
        duplicateOf: null,
        replayOf: null,
        receivedAt: new Date(),
        ...fields,
      };
      await messages.insert(message);
      if (history !== undefined) messages.recordHistory(message.id, history);
      return message;
    },
    archive: store,
    incident(messageId, fields = {}) {
      const snapshot = {
        id: messageId,
        environment: fields.environment ?? "test",
        state: fields.state ?? ("failed" as const),
        since: fields.since ?? new Date(Date.now() - 10 * 60_000),
        error: { code: "MISSING_SEGMENT", message: fields.error ?? "Segment BGM is missing." },
      };
      source.add({ fileName: fields.fileName ?? "orders.edi", snapshot });
      return incidentId(snapshot.state === "failed" ? "failed" : "stuck", snapshot);
    },
    sweep: () => void outbox.requested.splice(0),
    close: () => app.close(),
  };
}
