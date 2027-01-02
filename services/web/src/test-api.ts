import type { Components } from "@libredi/contracts/api";
import type { ApiToken, Role } from "./session.tsx";

// What the console loads when it is needed is loaded before the tests: a page then opens at once,
// and a test does not wait for its modules to be compiled, which a busy machine makes slow.
import.meta.glob(
  [
    "./routes/*Page.tsx",
    "./features/mappings/MappingEditorPage.tsx",
    "./features/first-run/FirstRunGuide.tsx",
    "./features/errors/ErrorPanel.tsx",
  ],
  { eager: true },
);

type Message = Components["schemas"]["Message"];
type Schemas = Components["schemas"];

/** What names the promotion there is to review, until `config.reviewed` names another. */
export const DIGEST = "d".repeat(64);

/** When the first alert settings of an environment are saved. */
const SAVED_AT = Date.parse("2030-10-15T09:00:00.000Z");

/**
 * A fake api for the tests: the routes the console calls, with tokens checked like the real
 * service does (401 unknown or revoked, 403 below the role). It answers through `fetch`.
 */
export function fakeApi() {
  const tokens = new Map<string, ApiToken>();
  const calls: string[] = [];
  const messages: Message[] = [];
  /** The replays asked, with their idempotency key and body. */
  const replays: { id: string; key: string | null; body: unknown }[] = [];
  /** The bulk replays asked (#124), with their idempotency key and body. */
  const bulkReplays: { environment: string; key: string | null; body: unknown }[] = [];
  const contents = new Map<string, Uint8Array<ArrayBuffer>>();
  /** What the worker recorded of each message (#122), and the archived files they name. */
  const histories = new Map<string, Partial<Schemas["MessageHistory"]>>();
  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  const config = {
    /** Messages without a flow that several could handle. */
    ambiguous: new Set<string>(),
    /** Failed messages whose file went through by another replay, which the lists do not say. */
    delivered: new Set<string>(),
    /** The digest of the promotion there is to review. */
    reviewed: DIGEST,
    /** What is turned off in production, as the check says it. */
    promotionWarnings: [] as string[],
    partners: [] as Schemas["Partner"][],
    /** The numbering of the interchanges to a partner, by its id (#784), and the bodies of the PUTs. */
    numbering: {} as Record<string, Omit<Schemas["InterchangeNumbering"], "nextReference">>,
    numberingPuts: [] as unknown[],
    endpoints: [] as Schemas["Endpoint"][],
    mappings: [] as Schemas["Mapping"][],
    flows: [] as Schemas["Flow"][],
    /** The alert settings saved through the api, by environment (#548); the defaults otherwise. */
    alertSettings: new Map<string, Schemas["AlertSettingsView"]>(),
    /** The bodies of the PUTs of alert settings, and the environments of the test alerts asked. */
    alertUpdates: [] as Schemas["AlertSettingsUpdate"][],
    alertTests: [] as string[],
    /** The incidents the alerts list answers, by environment, and the acknowledgements asked. */
    incidents: [] as { environment: string; item: Schemas["AlertIncident"] }[],
    acknowledgements: [] as { environment: string; incident: string; body: unknown }[],
    /** Newest last, as the api appends them. */
    audit: [] as Schemas["AuditEntry"][],
    /** What the connection test answers, and the queries it was called with. */
    endpointTest: { ok: true, durationMs: 10, steps: [] } as Schemas["EndpointTestResult"],
    endpointTests: [] as string[],
    /** Sealed secrets by "environment/endpointId": what the list answers, never a value. */
    secrets: new Map<string, Schemas["EndpointSecret"][]>(),
    /** The PUTs of sealed secrets, as sent (the value included, so a test can check it). */
    secretPuts: [] as { path: string; body: unknown }[],
    /** True when the api has no public sealing key: every secret route answers 503. */
    secretsUnavailable: false,
    /** What sample validation answers, and the bodies it received. */
    sampleLibrary: { registries: [], overrides: [] } as Schemas["SampleLibraryView"],
    sampleReport: undefined as Schemas["SampleValidationResult"] | undefined,
    samples: [] as Record<string, unknown>[],
    /** The bodies of the rotations of tokens. */
    rotations: [] as Record<string, unknown>[],
    /** The rows GET /usage answers, whatever the period asked. */
    usage: [] as Schemas["UsageRow"][],
    /** Documents of mapping versions, by "mappingId@version". */
    versions: new Map<string, Record<string, unknown>>(),
    /** The bodies of the POSTs that created mappings and versions, and the files sent to the intake. */
    mappingPosts: [] as { path: string; body: unknown }[],
    intakes: [] as {
      environment: string | null;
      partnerId: string | null;
      fileName: string | null;
      key: string | null;
      bytes: Uint8Array;
    }[],
  };
  /** The message of each file sent to the intake, in the order of `config.intakes`. */
  const intakeIds: string[] = [];
  /** The Libredi-Client header of each call. */
  const clients: (string | null)[] = [];
  let nextId = 100;
  /** The report of a flow whose name contains "broken": a failing fixture and a low field. */
  const refusedReport = {
    passed: false,
    digest: DIGEST,
    problems: [],
    warnings: [],
    mappings: [
      {
        mappingId: "1",
        name: "orders in",
        version: 1,
        lowConfidence: ["number"],
        fixtures: [
          {
            name: "one line",
            passed: false,
            differences: ['number: expected "1", got "2"'],
            error: null,
          },
        ],
      },
    ],
  };
  const stamp = { createdAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-01T10:00:00.000Z" };
  let ready = true;
  let offline = false;
  // Every route but the token's own answers this error: a page whose data cannot be loaded.
  let failing: number | undefined;
  let counter = 0;
  /** When the last change was made: each is a second after the one before. */
  let clock = Date.parse("2026-11-02T09:30:00.000Z");

  const add = (
    name: string,
    role: Role,
    environments: ApiToken["environments"] = ["test", "production"],
    assistant = false,
  ): string => {
    counter += 1;
    const id = `00000000000000${String(counter).padStart(2, "0")}`;
    tokens.set(`libredi_${id}_${"s".repeat(43)}`, {
      id,
      name,
      role,
      environments,
      assistant,
      createdAt: "2026-11-01T10:00:00.000Z",
      expiresAt: null,
      revokedAt: null,
      retiresAt: null,
    });
    return `libredi_${id}_${"s".repeat(43)}`;
  };

  const json = (status: number, body?: unknown) =>
    new Response(body === undefined ? null : JSON.stringify(body), {
      status,
      headers: {
        "content-type": status >= 400 ? "application/problem+json" : "application/json",
        "x-request-id": "fake-request",
      },
    });
  const numbering = (partner: string): Schemas["InterchangeNumbering"] => {
    const it = config.numbering[partner] ?? { prefix: "", width: 0, next: 1, state: "unset" };
    return { ...it, nextReference: it.prefix + String(it.next).padStart(it.width, "0") };
  };
  const problem = (status: number, title: string) =>
    json(status, { type: "about:blank", title, status });

  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input), "http://console.test");
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url.pathname}${url.search}`);
    clients.push(new Headers(init?.headers).get("libredi-client"));
    if (offline) throw new TypeError("Failed to fetch");
    const path = url.pathname.replace(/^\/api/, "");
    if (path === "/readyz") {
      return json(ready ? 200 : 503, {
        status: ready ? "ready" : "not_ready",
        service: "api",
        checks: { database: ready ? "ok" : "failed" },
      });
    }
    const header = new Headers(init?.headers).get("authorization") ?? "";
    const me = tokens.get(header.replace(/^Bearer /, ""));
    if (me === undefined || me.revokedAt !== null) return problem(401, "Unauthorized");
    if (path === "/auth/me") return json(200, me);
    // Like the api (#274): an environment the token does not have is refused.
    const named = /^\/environments\/(\w+)\//.exec(path)?.[1] ?? url.searchParams.get("environment");
    if (
      named !== null &&
      (named === "test" || named === "production") &&
      !me.environments.includes(named)
    ) {
      return problem(403, "Forbidden");
    }
    if (failing !== undefined) return problem(failing, "Failing on purpose");
    const replayRoute = /^\/environments\/(\w+)\/messages\/([\w-]+)\/replay$/.exec(path);
    if (replayRoute !== null && method === "POST") {
      if (me.role === "viewer") return problem(403, "Forbidden");
      if (replayRoute[1] === "production" && me.role !== "admin") return problem(403, "Forbidden");
      const original = messages.find((m) => m.id === replayRoute[2]);
      if (original === undefined) return problem(404, "Not Found");
      if (!["failed", "delivered", "acknowledged", "duplicate"].includes(original.state)) {
        return problem(409, "Conflict");
      }
      if (config.ambiguous.has(original.id) && !String(init?.body).includes('"flowId"')) {
        return json(422, {
          type: "about:blank",
          title: "Unprocessable Content",
          status: 422,
          code: "FLOW_AMBIGUOUS",
        });
      }
      if (
        config.delivered.has(original.id) &&
        !String(init?.body).includes('"deliverAgain":true')
      ) {
        return json(409, {
          type: "about:blank",
          title: "Conflict",
          status: 409,
          code: "WOULD_DELIVER_AGAIN",
        });
      }
      const n = String(messages.length + 1).padStart(12, "0");
      const replay: Message = {
        ...original,
        id: `01900000-0000-7000-8000-${n}`,
        state: "received",
        replayOf: original.id,
        receivedAt: "2026-11-02T10:00:00.000Z",
        error: null,
      };
      messages.push(replay);
      replays.push({
        id: original.id,
        key: new Headers(init?.headers).get("idempotency-key"),
        body: JSON.parse(String(init?.body ?? "{}")),
      });
      return json(201, replay);
    }
    const bulkRoute = /^\/environments\/(\w+)\/messages\/replays$/.exec(path);
    if (bulkRoute !== null && method === "POST") {
      if (me.role === "viewer") return problem(403, "Forbidden");
      if (bulkRoute[1] === "production" && me.role !== "admin") return problem(403, "Forbidden");
      const key = new Headers(init?.headers).get("idempotency-key");
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messageIds: string[];
        deliverAgain?: string[];
      };
      bulkReplays.push({ environment: bulkRoute[1] ?? "", key, body });
      const items = body.messageIds.map((messageId) => {
        const original = messages.find((m) => m.id === messageId && m.environment === bulkRoute[1]);
        if (
          original === undefined ||
          !["failed", "delivered", "acknowledged"].includes(original.state)
        ) {
          return {
            messageId,
            outcome: "refused" as const,
            replayId: null,
            status: original === undefined ? 404 : 409,
            detail:
              original === undefined
                ? "There is no message with this id in this environment."
                : `A message is replayed once failed, delivered or acknowledged; this one is ${original.state}.`,
          };
        }
        if (
          (original.state !== "failed" || config.delivered.has(messageId)) &&
          body.deliverAgain?.includes(messageId) !== true
        ) {
          return {
            messageId,
            outcome: "refused" as const,
            replayId: null,
            status: 409,
            code: "WOULD_DELIVER_AGAIN",
            detail: "Another message of the same file is delivered.",
          };
        }
        const n = String(messages.length + 1).padStart(12, "0");
        const replay: Message = {
          ...original,
          id: `01900000-0000-7000-8000-${n}`,
          state: "received",
          replayOf: original.id,
          receivedAt: "2026-11-02T10:00:00.000Z",
          error: null,
        };
        messages.push(replay);
        return {
          messageId,
          outcome: "replayed" as const,
          replayId: replay.id,
          status: null,
          detail: null,
        };
      });
      const count = (outcome: string) => items.filter((item) => item.outcome === outcome).length;
      return json(200, {
        replayed: count("replayed"),
        alreadyReplayed: 0,
        refused: count("refused"),
        items,
      });
    }
    if (path === "/messages/counts" && method === "GET") {
      const counts = new Map<
        string,
        { partnerId: string | null; state: Message["state"]; count: number }
      >();
      for (const m of messages.filter(
        (m) => m.environment === url.searchParams.get("environment"),
      )) {
        const slot = JSON.stringify([m.partnerId, m.state]);
        counts.set(slot, {
          partnerId: m.partnerId,
          state: m.state,
          count: (counts.get(slot)?.count ?? 0) + 1,
        });
      }
      return json(200, {
        environment: url.searchParams.get("environment"),
        since: "2026-10-25T10:00:00.000Z",
        rows: [...counts.values()],
      });
    }
    const messageRoute =
      /^\/messages\/([\w-]+)(\/content|\/history|\/files\/([0-9a-f]{64}))?$/.exec(path);
    if (messageRoute !== null && method === "GET") {
      const found = messages.find((m) => m.id === messageRoute[1]);
      if (found === undefined) return problem(404, "Not Found");
      if (messageRoute[2] === undefined) return json(200, found);
      const recorded = histories.get(found.id) ?? {};
      if (messageRoute[2] === "/history") {
        return json(200, {
          processedWith: null,
          replayedWith: found.replayOf === null ? null : [],
          acknowledgements: { requested: null, awaitedSince: null, count: 0, items: [] },
          error: null,
          transitions: [],
          transitionsTruncated: false,
          documents: [],
          outputs: [],
          ...recorded,
          replays: messages
            .filter((m) => m.replayOf === found.id)
            .sort((a, b) => (a.id < b.id ? 1 : -1))
            .map(({ id, state, receivedAt }) => ({ id, state, receivedAt })),
        });
      }
      const sha256 = messageRoute[3];
      if (sha256 !== undefined) {
        // Like the api: only a file the history of the message names.
        const named =
          (recorded.documents ?? []).some(
            (d) => d.edifact?.sha256 === sha256 || d.canonical?.sha256 === sha256,
          ) || (recorded.outputs ?? []).some((o) => o.files.some((f) => f.sha256 === sha256));
        const bytes = files.get(sha256);
        if (!named || bytes === undefined) return problem(404, "Not Found");
        return new Response(bytes, {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        });
      }
      return new Response(contents.get(found.id) ?? new Uint8Array(), {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    }
    if (path === "/messages" && method === "POST") {
      if (me.role === "viewer") return problem(403, "Forbidden");
      // As the api (#480): a file sent to the intake is a partner's, who must be named.
      if (!url.searchParams.get("partnerId")) return problem(422, "Unprocessable Content");
      const sent = init?.body;
      // Bytes from another realm (jsdom, node) are not `instanceof Uint8Array`: look at the view.
      const bytes = ArrayBuffer.isView(sent)
        ? new Uint8Array(sent.buffer.slice(sent.byteOffset, sent.byteOffset + sent.byteLength))
        : new TextEncoder().encode(String(sent ?? ""));
      // As the api: the same bytes of the same partner again are a duplicate, not processed.
      const first = config.intakes.findIndex(
        (intake) =>
          intake.environment === url.searchParams.get("environment") &&
          intake.partnerId === url.searchParams.get("partnerId") &&
          new TextDecoder().decode(intake.bytes) === new TextDecoder().decode(bytes),
      );
      const original = first === -1 ? undefined : intakeIds[first];
      config.intakes.push({
        environment: url.searchParams.get("environment"),
        partnerId: url.searchParams.get("partnerId"),
        fileName: url.searchParams.get("fileName"),
        key: new Headers(init?.headers).get("idempotency-key"),
        bytes,
      });
      const id = addMessage({
        environment: url.searchParams.get("environment") as "test" | "production",
        partnerId: url.searchParams.get("partnerId"),
        fileName: url.searchParams.get("fileName") ?? "file",
        size: bytes.length,
        ...(original === undefined ? {} : { state: "duplicate", duplicateOf: original }),
      });
      intakeIds.push(id);
      return json(
        201,
        messages.find((m) => m.id === id),
      );
    }
    if (path === "/messages" && method === "GET") {
      const query = url.searchParams;
      const limit = Number(query.get("limit") ?? "50");
      const cursor = query.get("cursor");
      const matching = messages
        .filter((m) => m.environment === query.get("environment"))
        .filter((m) => !query.has("state") || m.state === query.get("state"))
        .filter((m) => !query.has("partnerId") || m.partnerId === query.get("partnerId"))
        .filter((m) => cursor === null || m.id < cursor)
        .sort((a, b) => (a.id < b.id ? 1 : -1));
      const page = matching.slice(0, limit);
      const next = matching.length > limit ? (page.at(-1)?.id ?? null) : null;
      return json(200, { items: page, nextCursor: next });
    }
    const body = () => JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    const environment = /^\/environments\/(\w+)\//.exec(path)?.[1];
    const changedSince = () =>
      json(409, {
        type: "about:blank",
        title: "Conflict",
        status: 409,
        code: "CHANGED_SINCE_READ",
        detail: "It was changed after you read it: read it again, then make your change.",
      });
    /** Changes a record, unless it was changed since the state the caller read (#687). */
    const change = (record: { updatedAt: string }) => {
      const { expectedUpdatedAt, ...changes } = body();
      if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== record.updatedAt) {
        return changedSince();
      }
      clock += 1_000;
      Object.assign(record, changes, { updatedAt: new Date(clock).toISOString() });
      return json(200, record);
    };
    if (method === "GET") {
      const numbered = /^\/environments\/\w+\/partners\/(\w+)\/numbering$/.exec(path)?.[1];
      if (numbered !== undefined) return json(200, numbering(numbered));
      if (path.endsWith("/partners")) {
        return json(200, { items: config.partners.filter((p) => p.environment === environment) });
      }
      if (path === "/mappings") return json(200, { items: config.mappings });
      if (path.endsWith("/endpoints")) {
        return json(200, { items: config.endpoints.filter((e) => e.environment === environment) });
      }
      if (path.endsWith("/flows")) {
        return json(200, { items: config.flows.filter((f) => f.environment === environment) });
      }
      if (path.endsWith("/alert-settings")) {
        return json(
          200,
          config.alertSettings.get(environment ?? "") ?? {
            environment: environment as "test" | "production",
            failed: true,
            stuckAfterMinutes: 60,
            acknowledgementWithinMinutes: null,
            consoleUrl: "http://localhost:8080",
            channels: [],
            savedAt: null,
          },
        );
      }
      if (path.endsWith("/alerts")) {
        const limit = Number(url.searchParams.get("limit") ?? "100");
        const all = config.incidents
          .filter((entry) => entry.environment === environment)
          .map((entry) => entry.item);
        return json(200, { items: all.slice(0, limit), truncated: all.length > limit });
      }
    }
    const acknowledge = /^\/environments\/(\w+)\/alerts\/(\w+)\/acknowledge$/.exec(path);
    if (acknowledge !== null && method === "POST") {
      const [, forEnvironment = "", incident = ""] = acknowledge;
      if (me.role === "viewer" || (forEnvironment === "production" && me.role !== "admin")) {
        return problem(403, "Forbidden");
      }
      const found = config.incidents.find(
        (entry) => entry.environment === forEnvironment && entry.item.incident === incident,
      );
      if (found === undefined) return problem(404, "Not Found");
      const asked = JSON.parse(String(init?.body ?? "{}")) as { note?: string };
      config.acknowledgements.push({ environment: forEnvironment, incident, body: asked });
      const first = found.item.acknowledged === null;
      found.item = {
        ...found.item,
        acknowledged: found.item.acknowledged ?? {
          at: "2026-12-12T09:30:00.000Z",
          tokenId: me.id,
          note: asked.note ?? null,
        },
      };
      return json(first ? 201 : 200, found.item);
    }
    if (path === "/environments/test/samples/library" && method === "GET") {
      if (me.role === "viewer") return problem(403, "Forbidden");
      return json(200, config.sampleLibrary);
    }
    if (path === "/environments/test/samples/validate" && method === "POST") {
      if (me.role === "viewer") return problem(403, "Forbidden");
      config.samples.push(body());
      return json(200, config.sampleReport);
    }
    const secretRoute = /^\/environments\/(\w+)\/endpoints\/(\w+)\/secrets(?:\/([\w-]+))?$/.exec(
      path,
    );
    if (secretRoute !== null) {
      const key = `${secretRoute[1]}/${secretRoute[2]}`;
      const field = secretRoute[3];
      const stored = config.secrets.get(key) ?? [];
      if (method !== "GET" && me.role !== "admin") return problem(403, "Forbidden");
      if (config.secretsUnavailable) {
        return json(503, {
          type: "about:blank",
          title: "Service Unavailable",
          status: 503,
          detail: "Set LIBREDI_SEAL_PUBLIC_KEY to store secrets.",
        });
      }
      if (field === undefined && method === "GET") return json(200, { items: stored });
      if (field !== undefined && method === "PUT") {
        config.secretPuts.push({ path, body: body() });
        const entry = { field, keyId: "test-1", updatedAt: "2026-11-02T09:30:00.000Z" };
        config.secrets.set(key, [...stored.filter((s) => s.field !== field), entry]);
        return json(200, entry);
      }
      if (field !== undefined && method === "DELETE") {
        if (!stored.some((s) => s.field === field)) return problem(404, "Not Found");
        config.secrets.set(
          key,
          stored.filter((s) => s.field !== field),
        );
        return json(204);
      }
    }
    const endpointTest = /^\/environments\/\w+\/endpoints\/\w+\/test$/.exec(path);
    if (endpointTest !== null && method === "POST") {
      if (me.role === "viewer") return problem(403, "Forbidden");
      config.endpointTests.push(`${path}${url.search}`);
      return json(200, config.endpointTest);
    }
    const versionRoute = /^\/mappings\/(\w+)\/versions\/(\d+)$/.exec(path);
    if (versionRoute !== null && method === "GET") {
      const document = config.versions.get(`${versionRoute[1]}@${versionRoute[2]}`);
      if (document === undefined) return problem(404, "Not Found");
      return json(200, {
        mappingId: versionRoute[1],
        version: Number(versionRoute[2]),
        status: "draft",
        sha256: "0".repeat(64),
        document,
        createdAt: stamp.createdAt,
        promotedAt: null,
      });
    }
    if (me.role !== "admin") return problem(403, "Forbidden");
    if (path === "/audit" && method === "GET") {
      const query = url.searchParams;
      const limit = Number(query.get("limit") ?? "50");
      const cursor = query.get("cursor");
      const newest = [...config.audit].reverse();
      const start = cursor === null ? 0 : newest.findIndex((e) => e.id === cursor) + 1;
      const matching = newest
        .slice(start)
        .filter((e) => !query.has("action") || e.action === query.get("action"))
        .filter((e) => !query.has("environment") || e.environment === query.get("environment"))
        .filter((e) => !query.has("tokenId") || e.tokenId === query.get("tokenId"));
      const page = matching.slice(0, limit);
      const next = matching.length > limit ? (page.at(-1)?.id ?? null) : null;
      return json(200, { items: page, nextCursor: next });
    }
    if (path.endsWith("/alert-settings") && method === "PUT") {
      const { expectedSavedAt, ...update } = body() as unknown as Schemas["AlertSettingsUpdate"];
      const savedAt = config.alertSettings.get(environment ?? "")?.savedAt ?? null;
      if (expectedSavedAt !== undefined && expectedSavedAt !== savedAt) return changedSince();
      config.alertUpdates.push(update);
      const saved: Schemas["AlertSettingsView"] = {
        ...update,
        environment: environment as "test" | "production",
        savedAt: new Date(savedAt === null ? SAVED_AT : Date.parse(savedAt) + 1_000).toISOString(),
      };
      config.alertSettings.set(environment ?? "", saved);
      return json(200, saved);
    }
    if (path.endsWith("/alert-settings/test") && method === "POST") {
      const channels = config.alertSettings.get(environment ?? "")?.channels.length ?? 0;
      if (channels === 0) return problem(409, "Conflict");
      config.alertTests.push(environment ?? "");
      return json(202, { id: "ab".repeat(32), channels });
    }
    if (path === "/usage" && method === "GET") {
      const totals = config.usage.reduce(
        (sum, row) => ({
          received: sum.received + row.received,
          duplicates: sum.duplicates + row.duplicates,
          delivered: sum.delivered + row.delivered,
          failed: sum.failed + row.failed,
          archivedBytes: sum.archivedBytes + row.archivedBytes,
          translationMs: sum.translationMs + row.translationMs,
          translations: sum.translations + row.translations,
        }),
        {
          received: 0,
          duplicates: 0,
          delivered: 0,
          failed: 0,
          archivedBytes: 0,
          translationMs: 0,
          translations: 0,
        },
      );
      return json(200, {
        from: url.searchParams.get("from"),
        to: url.searchParams.get("to"),
        rows: config.usage,
        totals,
      });
    }
    if (path.endsWith("/promotion/check") && method === "POST") {
      const flow = config.flows.find((f) => path.includes(`/flows/${f.id}/`));
      return json(
        200,
        flow?.name.includes("broken")
          ? refusedReport
          : {
              passed: true,
              digest: config.reviewed,
              mappings: [],
              problems: [],
              warnings: config.promotionWarnings,
            },
      );
    }
    if (path === "/mappings" && method === "POST") {
      const mapping = {
        id: String(nextId++),
        latestVersion: null,
        createdAt: stamp.createdAt,
        ...body(),
      } as unknown as Schemas["Mapping"];
      config.mappings.push(mapping);
      config.mappingPosts.push({ path, body: body() });
      return json(201, mapping);
    }
    const versionPost = /^\/mappings\/(\w+)\/versions$/.exec(path);
    if (versionPost !== null && method === "POST") {
      const mapping = config.mappings.find((m) => m.id === versionPost[1]);
      if (mapping === undefined) return problem(404, "Not Found");
      const version = (mapping.latestVersion ?? 0) + 1;
      mapping.latestVersion = version;
      const document = body()["document"] as Record<string, unknown>;
      config.versions.set(`${mapping.id}@${version}`, document);
      config.mappingPosts.push({ path, body: body() });
      return json(201, {
        mappingId: mapping.id,
        version,
        status: "draft",
        sha256: "0".repeat(64),
        document,
        createdAt: stamp.createdAt,
        promotedAt: null,
      });
    }
    if (path.endsWith("/partners") && method === "POST") {
      const partner = {
        id: String(nextId++),
        environment,
        active: true,
        identifiers: [],
        ...stamp,
        ...body(),
      } as unknown as Schemas["Partner"];
      config.partners.push(partner);
      return json(201, partner);
    }
    const numbered = /^\/environments\/\w+\/partners\/(\w+)\/numbering$/.exec(path)?.[1];
    if (numbered !== undefined && method === "PUT") {
      config.numberingPuts.push(body());
      const { next } = body() as { next?: number };
      const before = numbering(numbered);
      if (next !== undefined && before.state === "used" && next < before.next) {
        const detail = `The next interchange to this partner is number ${before.next}.`;
        return json(409, { type: "about:blank", title: "Conflict", status: 409, detail });
      }
      config.numbering[numbered] = {
        ...before,
        state: before.state === "used" ? "used" : "set",
        ...body(),
      };
      return json(200, numbering(numbered));
    }
    const partnerUpdate = /^\/environments\/\w+\/partners\/(\w+)$/.exec(path);
    if (partnerUpdate !== null && method === "PATCH") {
      const partner = config.partners.find((p) => p.id === partnerUpdate[1]);
      return partner === undefined ? problem(404, "Not Found") : change(partner);
    }
    if (path.endsWith("/endpoints") && method === "POST") {
      const endpoint = {
        id: String(nextId++),
        environment,
        partnerId: null,
        settings: {},
        enabled: true,
        ...stamp,
        ...body(),
      } as unknown as Schemas["Endpoint"];
      config.endpoints.push(endpoint);
      return json(201, endpoint);
    }
    const endpointUpdate = /^\/environments\/(\w+)\/endpoints\/(\w+)$/.exec(path);
    if (endpointUpdate !== null && method === "PATCH") {
      const endpoint = config.endpoints.find(
        (e) => e.environment === endpointUpdate[1] && e.id === endpointUpdate[2],
      );
      return endpoint === undefined ? problem(404, "Not Found") : change(endpoint);
    }
    if (path.endsWith("/flows") && method === "POST") {
      const flow = {
        id: String(nextId++),
        environment,
        associationCode: "",
        settings: {},
        enabled: true,
        ...stamp,
        ...body(),
      } as unknown as Schemas["Flow"];
      config.flows.push(flow);
      return json(201, flow);
    }
    const flowUpdate = /^\/environments\/(\w+)\/flows\/(\w+)$/.exec(path);
    if (flowUpdate !== null && method === "PATCH") {
      const flow = config.flows.find(
        (f) => f.environment === flowUpdate[1] && f.id === flowUpdate[2],
      );
      return flow === undefined ? problem(404, "Not Found") : change(flow);
    }
    if (path.endsWith("/promotion") && method === "POST") {
      if (body()["reviewed"] !== config.reviewed) return problem(409, "Conflict");
      const flow = config.flows.find((f) => path.includes(`/flows/${f.id}/`));
      if (flow?.name.includes("broken")) {
        return json(422, {
          type: "about:blank",
          title: "Unprocessable Content",
          status: 422,
          promotion: refusedReport,
        });
      }
      const promoted = {
        ...(flow as Schemas["Flow"]),
        id: String(nextId++),
        environment: "production",
      };
      config.flows.push(promoted);
      return json(200, {
        flow: promoted,
        report: { passed: true, digest: DIGEST, mappings: [], problems: [], warnings: [] },
      });
    }
    if (path === "/tokens" && method === "GET") {
      return json(200, { items: [...tokens.values()] });
    }
    if (path === "/tokens" && method === "POST") {
      const body = JSON.parse(String(init?.body)) as {
        name: string;
        role: Role;
        environments?: ApiToken["environments"];
        assistant?: boolean;
      };
      const secret = add(body.name, body.role, body.environments ?? ["test"], body.assistant);
      return json(201, { token: tokens.get(secret), secret });
    }
    const rotated = /^\/tokens\/(\w+)\/rotation$/.exec(path)?.[1];
    if (rotated !== undefined && method === "POST") {
      const [, old] = [...tokens].find(([, token]) => token.id === rotated) ?? [];
      if (old === undefined) return problem(404, "Not Found");
      if (old.revokedAt !== null || old.retiresAt !== null) return problem(409, "Conflict");
      config.rotations.push(body());
      Object.assign(old, { retiresAt: "2099-11-02T00:00:00.000Z" });
      const secret = add(old.name, old.role, old.environments);
      return json(201, { token: tokens.get(secret), secret, retiring: old });
    }
    const revoke = /^\/tokens\/(\w+)$/.exec(path);
    if (revoke !== null && method === "DELETE") {
      // As the api: the last active admin token is never revoked (409, with what to do). The api
      // also refuses the last admin of one environment, and counts retiring tokens apart: not
      // modelled here.
      const activeAdmins = [...tokens.values()].filter(
        (token) => token.role === "admin" && !token.assistant && token.revokedAt == null,
      );
      if (activeAdmins.length === 1 && activeAdmins[0]?.id === revoke[1]) {
        return json(409, {
          type: "about:blank",
          title: "Conflict",
          status: 409,
          detail:
            "This is the last active admin token: revoking it would lock every administrator out. Create another admin token first.",
        });
      }
      for (const [secret, token] of tokens) {
        if (token.id === revoke[1])
          tokens.set(secret, { ...token, revokedAt: "2026-11-02T00:00:00.000Z" });
      }
      return json(204);
    }
    return problem(404, "Not Found");
  }) as typeof globalThis.fetch;

  /** Adds a message; ids sort in the order messages are added. */
  const addMessage = (fields: Partial<Message> = {}, content?: string) => {
    const n = String(messages.length + 1).padStart(12, "0");
    if (content !== undefined)
      contents.set(`01900000-0000-7000-8000-${n}`, new TextEncoder().encode(content));
    messages.push({
      id: `01900000-0000-7000-8000-${n}`,
      environment: "test",
      direction: "inbound",
      partnerId: null,
      endpointId: null,
      fileSha256: "0".repeat(64),
      fileName: `file-${messages.length + 1}.edi`,
      size: 1234,
      state: "received",
      duplicateOf: null,
      replayOf: null,
      receivedAt: "2026-11-01T10:00:00.000Z",
      error: null,
      ...fields,
    });
    return `01900000-0000-7000-8000-${n}`;
  };

  /** Archives a file and gives the SHA-256 to name it by (not a real digest: a counter). */
  const addFile = (text: string) => {
    const sha256 = String(files.size + 1).padStart(64, "f");
    files.set(sha256, new TextEncoder().encode(text));
    return { sha256, size: new TextEncoder().encode(text).length };
  };

  return {
    fetch,
    calls,
    replays,
    bulkReplays,
    /** The messages as the api has them: a test may change one behind the console's back. */
    messages,
    histories,
    addFile,
    clients,
    config,
    add,
    addMessage,
    setOffline: (value: boolean) => {
      offline = value;
    },
    /** Makes every route but `/auth/me` answer `status`, or answer again with `undefined`. */
    setFailing: (status: number | undefined) => {
      failing = status;
    },
    setReady: (value: boolean) => {
      ready = value;
    },
    revokeAll: () => {
      for (const [secret, token] of tokens)
        tokens.set(secret, { ...token, revokedAt: "2026-11-02T00:00:00.000Z" });
    },
  };
}
