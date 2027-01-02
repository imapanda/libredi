import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { type AuditLog, audit, audited, recordChange } from "../audit/log.ts";
import { byAssistant } from "../audit/mcp.ts";
import { roleAllows } from "../auth/roles.ts";
import { MAPPING_VERSION_BYTES, SLOW_ROUTE_TIMEOUT_MS } from "../limits.ts";
import { givenBack, hasMasked, maskedSettings } from "../masked.ts";
import { sendProblem } from "../problem.ts";
import {
  Endpoint,
  EndpointList,
  EndpointUpdate,
  EnvironmentList,
  Flow,
  FlowList,
  FlowUpdate,
  InterchangeNumbering,
  Mapping,
  MappingList,
  MappingVersion,
  MappingVersionList,
  NewEndpoint,
  NewFlow,
  NewInterchangeNumbering,
  NewMapping,
  NewMappingVersion,
  NewPartner,
  Partner,
  PartnerList,
  PartnerUpdate,
  PromotionReport,
  PromotionRequest,
  PromotionResult,
} from "../schemas.ts";
import type { ZodTypeProvider } from "../zod.ts";
import type * as model from "./model.ts";
import { nextReference } from "./model.ts";
import { EndpointsQuery, FlowsQuery, NamedQuery, pageOf } from "./pages.ts";
import {
  ConfigurationError,
  type ConfigurationService,
  PROMOTION_CHANGED,
  PromotionRefused,
  secretsOfTheConnectors,
} from "./service.ts";

const iso = (date: Date) => date.toISOString();
const timestamps = <T extends { createdAt: Date; updatedAt: Date }>(value: T) => ({
  ...value,
  createdAt: iso(value.createdAt),
  updatedAt: iso(value.updatedAt),
});
const partnerView = (partner: model.Partner) =>
  timestamps({ ...partner, identifiers: [...partner.identifiers] });
const numberingView = (numbering: model.InterchangeNumbering) => ({
  ...numbering,
  nextReference: nextReference(numbering),
});
/**
 * Whether the caller reads the whole addresses of the settings (#469): an administrator, who may change
 * them. Not an assistant, whatever its role: what it reads goes to the model of its user (ADR 8).
 */
const readsWhole = (request: FastifyRequest) =>
  request.token !== null && roleAllows(request.token.role, "admin") && !byAssistant(request);
const endpointView = (endpoint: model.Endpoint, whole: boolean) =>
  timestamps({
    ...endpoint,
    settings: whole ? { ...endpoint.settings } : maskedSettings(endpoint.settings),
  });
/** The settings an assistant gives, each address it read masked as it is saved. */
function unmasked(
  given: Readonly<Record<string, unknown>>,
  saved: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const settings = givenBack(given, saved);
  if (hasMasked(settings)) {
    throw new ConfigurationError(
      400,
      "An address of the settings is masked (it ends with “…”), and is not the one saved there: give the whole address, or the one read for this setting.",
    );
  }
  return settings;
}
const flowView = (flow: model.Flow) =>
  timestamps({ ...flow, settings: { ...flow.settings }, mappings: [...flow.mappings] });
const versionSummary = (version: model.MappingVersionInfo) => ({
  ...version,
  createdAt: iso(version.createdAt),
  promotedAt: version.promotedAt === null ? null : iso(version.promotedAt),
});
const versionView = (version: model.MappingVersion) => ({
  ...versionSummary(version),
  document: { ...version.document },
});

type ReportView = z.input<typeof PromotionResult>["report"];

/** When what the caller read was last changed, when it says so (#687). */
const expectedOf = (expectedUpdatedAt: string | undefined) =>
  expectedUpdatedAt === undefined ? undefined : new Date(expectedUpdatedAt);

const EnvironmentParams = z.strictObject({
  environment: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
});
const IdParams = z.strictObject({ id: z.string() });
const EnvironmentIdParams = z.strictObject({
  environment: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  id: z.string(),
});
const VersionParams = z.strictObject({
  id: z.string(),
  version: z.string().regex(/^[1-9][0-9]{0,8}$/),
});

/** A page of the versions of a mapping: `cursor` is the number of the last one of the page before. */
const VersionsQuery = z.strictObject({
  limit: z
    .string()
    .regex(/^(?:[1-9][0-9]?|100)$/)
    .optional(),
  cursor: z
    .string()
    .regex(/^[1-9][0-9]{0,8}$/)
    .optional(),
});

/** A mapping file in YAML, which takes much more memory to read than JSON. */
const MAPPING_FILE_BYTES = 1024 * 1024;

/** A mapping file larger than {@link MAPPING_FILE_BYTES} (HTTP 413). */
class MappingFileTooLarge extends Error {
  override readonly name = "MappingFileTooLarge";
  readonly statusCode = 413;
  constructor() {
    super("A mapping file in YAML is at most 1 MiB: send a larger one as JSON.");
  }
}

/**
 * An assistant names the secrets a person stored for the endpoint, and no other (ADR 8): refused here,
 * whatever program calls with its token, as the tools of the MCP server refuse it.
 */
function refuseSecretsOfTheConnectors(
  request: FastifyRequest,
  reply: FastifyReply,
  settings: unknown,
): FastifyReply | undefined {
  const named = byAssistant(request) ? secretsOfTheConnectors(settings) : [];
  if (named.length === 0) return undefined;
  return sendProblem(request, reply, 403, {
    detail: `The setting "${named[0]}" names a secret by a variable or a file of the connectors, which a person does: an assistant uses {"stored": "<field>"}, whose value a person stores.`,
  });
}

/** Configuration: anyone signed in reads it, administrators change it. */
export function registerConfigurationRoutes(
  app: FastifyInstance,
  config: ConfigurationService,
  log: AuditLog,
): void {
  const api = app.withTypeProvider<ZodTypeProvider>();
  /** What was changed: the names of the fields sent, never their values (settings may hold paths). */
  const fields = (body: object) => ({ fields: Object.keys(body).sort() });
  const read = { access: "viewer" } as const;
  const write = { access: "admin" } as const;
  /** A change an assistant may make too, in test (ADR 8): said route by route. */
  const draft = { ...write, assistant: true } as const;

  api.get(
    "/environments",
    { config: read, schema: { response: { 200: EnvironmentList } } },
    () => ({
      items: config.environments().map(({ shadow, ...environment }) => ({
        ...environment,
        shadow: shadow === true,
      })),
    }),
  );

  // Partners belong to an environment: a token sees and changes only those of its environments.
  api.get(
    "/environments/:environment/partners",
    {
      config: read,
      schema: {
        params: EnvironmentParams,
        querystring: NamedQuery,
        response: { 200: PartnerList },
      },
    },
    (request) =>
      pageOf(
        request.query,
        (query) => config.listPartners(request.params.environment, query),
        partnerView,
      ),
  );
  api.get(
    "/environments/:environment/partners/:id",
    { config: read, schema: { params: EnvironmentIdParams, response: { 200: Partner } } },
    async (request) =>
      partnerView(await config.getPartner(request.params.environment, request.params.id)),
  );
  api.post(
    "/environments/:environment/partners",
    {
      config: draft,
      schema: { params: EnvironmentParams, body: NewPartner, response: { 201: Partner } },
    },
    async (request, reply) => {
      const partner = await audited(
        log,
        request,
        () => config.createPartner(request.params.environment, request.body),
        (partner) => ({
          action: "partner.create",
          environment: partner.environment,
          targetType: "partner",
          targetId: partner.id,
          details: { name: partner.name },
        }),
      );
      reply.code(201);
      return partnerView(partner);
    },
  );
  api.patch(
    "/environments/:environment/partners/:id",
    {
      config: draft,
      schema: { params: EnvironmentIdParams, body: PartnerUpdate, response: { 200: Partner } },
    },
    async (request) => {
      const { expectedUpdatedAt, ...change } = request.body;
      const partner = await audited(
        log,
        request,
        () =>
          config.updatePartner(
            request.params.environment,
            request.params.id,
            change,
            expectedOf(expectedUpdatedAt),
          ),
        (partner) => ({
          action: "partner.update",
          environment: partner.environment,
          targetType: "partner",
          targetId: partner.id,
          details: { name: partner.name, ...fields(change) },
        }),
      );
      return partnerView(partner);
    },
  );

  api.get(
    "/environments/:environment/partners/:id/numbering",
    {
      config: read,
      schema: { params: EnvironmentIdParams, response: { 200: InterchangeNumbering } },
    },
    async (request) =>
      numberingView(await config.numbering(request.params.environment, request.params.id)),
  );
  api.put(
    "/environments/:environment/partners/:id/numbering",
    {
      config: draft,
      schema: {
        params: EnvironmentIdParams,
        body: NewInterchangeNumbering,
        response: { 200: InterchangeNumbering },
      },
    },
    async (request) => {
      const { environment, id } = request.params;
      const { numbering } = await audited(
        log,
        request,
        () => config.setNumbering(environment, id, request.body),
        ({ partner, numbering: { prefix, width, next } }) => ({
          action: "partner.numbering",
          environment: partner.environment,
          targetType: "partner",
          targetId: partner.id,
          details: { name: partner.name, prefix, width, next },
        }),
      );
      return numberingView(numbering);
    },
  );

  api.get(
    "/environments/:environment/endpoints",
    {
      config: read,
      schema: {
        params: EnvironmentParams,
        querystring: EndpointsQuery,
        response: { 200: EndpointList },
      },
    },
    (request) =>
      pageOf(
        request.query,
        (query) => config.listEndpoints(request.params.environment, query),
        (endpoint) => endpointView(endpoint, readsWhole(request)),
      ),
  );
  api.get(
    "/environments/:environment/endpoints/:id",
    { config: read, schema: { params: EnvironmentIdParams, response: { 200: Endpoint } } },
    async (request) =>
      endpointView(
        await config.getEndpoint(request.params.environment, request.params.id),
        readsWhole(request),
      ),
  );
  api.post(
    "/environments/:environment/endpoints",
    {
      config: draft,
      schema: { params: EnvironmentParams, body: NewEndpoint, response: { 201: Endpoint } },
    },
    async (request, reply) => {
      const refused = refuseSecretsOfTheConnectors(request, reply, request.body.settings);
      if (refused !== undefined) return refused;
      if (byAssistant(request)) unmasked(request.body.settings ?? {}, {});
      const endpoint = await audited(
        log,
        request,
        () => config.createEndpoint(request.params.environment, request.body),
        (endpoint) => ({
          action: "endpoint.create",
          environment: request.params.environment,
          targetType: "endpoint",
          targetId: endpoint.id,
          details: { name: endpoint.name, kind: endpoint.kind },
        }),
      );
      reply.code(201);
      return endpointView(endpoint, readsWhole(request));
    },
  );
  api.patch(
    "/environments/:environment/endpoints/:id",
    {
      config: draft,
      schema: { params: EnvironmentIdParams, body: EndpointUpdate, response: { 200: Endpoint } },
    },
    async (request, reply) => {
      const refused = refuseSecretsOfTheConnectors(request, reply, request.body.settings);
      if (refused !== undefined) return refused;
      const { environment, id } = request.params;
      const { expectedUpdatedAt, ...change } = request.body;
      const endpoint = await audited(
        log,
        request,
        () =>
          config.updateEndpoint(
            environment,
            id,
            change,
            expectedOf(expectedUpdatedAt),
            ...(byAssistant(request) ? [unmasked] : []),
          ),
        (endpoint) => ({
          action: "endpoint.update",
          environment,
          targetType: "endpoint",
          targetId: endpoint.id,
          details: { name: endpoint.name, ...fields(change) },
        }),
      );
      return endpointView(endpoint, readsWhole(request));
    },
  );

  const mappingView = (mapping: model.ListedMapping) => ({
    ...mapping,
    createdAt: iso(mapping.createdAt),
  });
  api.get(
    "/mappings",
    { config: read, schema: { querystring: NamedQuery, response: { 200: MappingList } } },
    (request) => pageOf(request.query, (query) => config.listMappings(query), mappingView),
  );
  api.get(
    "/mappings/:id",
    { config: read, schema: { params: IdParams, response: { 200: Mapping } } },
    async (request) => mappingView(await config.getMapping(request.params.id)),
  );
  api.post(
    "/mappings",
    { config: draft, schema: { body: NewMapping, response: { 201: Mapping } } },
    async (request, reply) => {
      const mapping = await audited(
        log,
        request,
        () => config.createMapping(request.body),
        (mapping) => ({
          action: "mapping.create",
          environment: null,
          targetType: "mapping",
          targetId: mapping.id,
          details: { name: mapping.name },
        }),
      );
      reply.code(201);
      return mappingView(mapping);
    },
  );
  api.get(
    "/mappings/:id/versions",
    {
      config: read,
      schema: {
        params: IdParams,
        querystring: VersionsQuery,
        response: { 200: MappingVersionList },
      },
    },
    async (request) => {
      const { limit, cursor } = request.query;
      const page = await config.listVersions(request.params.id, {
        limit: limit === undefined ? 50 : Number(limit),
        before: cursor === undefined ? undefined : Number(cursor),
      });
      return {
        items: page.items.map(versionSummary),
        nextCursor: page.next === null ? null : String(page.next),
      };
    },
  );
  // Its own scope, for a parser of its own: a version is sent as JSON ({"document": ...}), or as
  // the mapping file itself in YAML (application/yaml), from a machine without Node.js. Both are
  // checked the same way (the schema, then the contract and the expressions).
  void app.register((scope, _options, done) => {
    scope.addContentTypeParser(
      "application/yaml",
      { parseAs: "buffer" },
      async (_request: unknown, body: Buffer) => {
        // Here and not in `bodyLimit`, which is that of the route, for both of its types.
        if (body.byteLength > MAPPING_FILE_BYTES) throw new MappingFileTooLarge();
        return { document: await config.readMappingFile(body.toString("utf8")) };
      },
    );
    scope.withTypeProvider<ZodTypeProvider>().post(
      "/mappings/:id/versions",
      {
        config: draft,
        // A mapping version, with its fixtures, can be larger than an ordinary request.
        bodyLimit: MAPPING_VERSION_BYTES,
        schema: { params: IdParams, body: NewMappingVersion, response: { 201: MappingVersion } },
      },
      async (request, reply) => {
        const version = await audited(
          log,
          request,
          () => config.createVersion(request.params.id, request.body.document),
          (version) => ({
            action: "mapping-version.create",
            environment: null,
            targetType: "mapping",
            targetId: version.mappingId,
            details: { version: version.version },
          }),
        );
        request.log.info(
          { mappingId: version.mappingId, version: version.version },
          "mapping version created",
        );
        reply.code(201);
        return versionView(version);
      },
    );
    done();
  });
  api.get(
    "/mappings/:id/versions/:version",
    { config: read, schema: { params: VersionParams, response: { 200: MappingVersion } } },
    async (request) =>
      versionView(await config.getVersion(request.params.id, Number(request.params.version))),
  );

  api.get(
    "/environments/:environment/flows",
    {
      config: read,
      schema: { params: EnvironmentParams, querystring: FlowsQuery, response: { 200: FlowList } },
    },
    (request) =>
      pageOf(
        request.query,
        (query) => config.listFlows(request.params.environment, query),
        flowView,
      ),
  );
  api.get(
    "/environments/:environment/flows/:id",
    { config: read, schema: { params: EnvironmentIdParams, response: { 200: Flow } } },
    async (request) =>
      flowView(await config.getFlow(request.params.environment, request.params.id)),
  );
  api.post(
    "/environments/:environment/flows",
    {
      config: draft,
      schema: { params: EnvironmentParams, body: NewFlow, response: { 201: Flow } },
    },
    async (request, reply) => {
      const flow = await audited(
        log,
        request,
        () => config.createFlow(request.params.environment, request.body),
        (flow) => ({
          action: "flow.create",
          environment: request.params.environment,
          targetType: "flow",
          targetId: flow.id,
          details: { name: flow.name },
        }),
      );
      reply.code(201);
      return flowView(flow);
    },
  );
  api.patch(
    "/environments/:environment/flows/:id",
    {
      config: draft,
      schema: { params: EnvironmentIdParams, body: FlowUpdate, response: { 200: Flow } },
    },
    async (request) => {
      const { environment, id } = request.params;
      const { expectedUpdatedAt, ...change } = request.body;
      const flow = await audited(
        log,
        request,
        () => config.updateFlow(environment, id, change, expectedOf(expectedUpdatedAt)),
        (flow) => ({
          action: "flow.update",
          environment,
          targetType: "flow",
          targetId: flow.id,
          details: { name: flow.name, ...fields(change) },
        }),
      );
      return flowView(flow);
    },
  );
  api.post(
    "/environments/:environment/flows/:id/promotion/check",
    {
      // It reads production's endpoints and flows: production is needed to check, as to promote.
      // The fixtures run in the translator, a few seconds each.
      config: {
        ...draft,
        environments: ["production"],
        timeoutMs: SLOW_ROUTE_TIMEOUT_MS,
        changesNothing: true,
      },
      schema: { params: EnvironmentIdParams, response: { 200: PromotionReport } },
    },
    async (request) =>
      structuredClone(
        await config.checkPromotion(request.params.environment, request.params.id),
      ) as ReportView,
  );
  api.post(
    "/environments/:environment/flows/:id/promotion",
    // Production is changed by the promotion: an admin of test alone cannot promote (#274).
    {
      // A person's decision (ADR 8): an assistant is not let in.
      config: {
        access: "admin",
        environments: ["production"],
        timeoutMs: SLOW_ROUTE_TIMEOUT_MS,
      },
      schema: {
        params: EnvironmentIdParams,
        body: PromotionRequest,
        response: { 200: PromotionResult },
      },
    },
    async (request, reply) => {
      const { environment, id } = request.params;
      try {
        const { flow, report } = await config.promoteFlow(environment, id, {
          reviewed: request.body.reviewed,
          // Both environments were acted on: an administrator of either finds what was done (#696).
          record: async ({ flow, partner, replaced, endpoints }) => {
            const versions = flow.mappings.map((step) => `${step.mappingId}@${step.version}`);
            await recordChange(log, request, {
              action: "flow.promote",
              environment,
              targetType: "flow",
              targetId: id,
              details: { name: flow.name, productionFlowId: flow.id, versions },
            });
            await recordChange(log, request, {
              action: "flow.promote",
              environment: flow.environment,
              targetType: "flow",
              targetId: flow.id,
              details: { name: flow.name, from: environment, fromFlowId: id, versions, replaced },
            });
            for (const endpoint of endpoints) {
              await recordChange(log, request, {
                action: "endpoint.update",
                environment: endpoint.environment,
                targetType: "endpoint",
                targetId: endpoint.id,
                details: { name: endpoint.name, partnerId: flow.partnerId, promotedWith: flow.id },
              });
            }
            if (partner === undefined) return;
            await recordChange(log, request, {
              action: "partner.create",
              environment: partner.environment,
              targetType: "partner",
              targetId: partner.id,
              details: { name: partner.name, promotedWith: flow.id },
            });
          },
        });
        request.log.info({ flowId: id, productionFlowId: flow.id }, "flow promoted");
        return { flow: flowView(flow), report: structuredClone(report) as ReportView };
      } catch (error) {
        if (error instanceof ConfigurationError && error.problemCode === PROMOTION_CHANGED) {
          await audit(log, request, {
            action: "flow.promote",
            environment,
            targetType: "flow",
            targetId: id,
            outcome: "refused",
            details: { refusal: PROMOTION_CHANGED },
          });
        }
        if (!(error instanceof PromotionRefused)) throw error;
        request.log.info(
          { flowId: request.params.id, problems: error.report.problems },
          "promotion refused",
        );
        await audit(log, request, {
          action: "flow.promote",
          environment: request.params.environment,
          targetType: "flow",
          targetId: request.params.id,
          outcome: "refused",
          details: {
            problems: error.report.problems.length,
            failingFixtures: error.report.mappings.reduce(
              (count, check) => count + check.fixtures.filter((fixture) => !fixture.passed).length,
              0,
            ),
            lowConfidenceFields: error.report.mappings.reduce(
              (count, check) => count + check.lowConfidence.length,
              0,
            ),
          },
        });
        return sendProblem(request, reply, 422, {
          detail:
            "The flow cannot be promoted: a fixture fails, a field has low confidence, or production lacks what it needs. See promotion.",
          promotion: structuredClone(error.report) as ReportView,
        });
      }
    },
  );
}
