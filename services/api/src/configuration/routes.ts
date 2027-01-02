import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { type AuditLog, audit } from "../audit/log.ts";
import { MAPPING_VERSION_BYTES, SLOW_ROUTE_TIMEOUT_MS } from "../limits.ts";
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
  PromotionResult,
} from "../schemas.ts";
import type { ZodTypeProvider } from "../zod.ts";
import type * as model from "./model.ts";
import { nextReference } from "./model.ts";
import { type ConfigurationService, PromotionRefused } from "./service.ts";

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
const endpointView = (endpoint: model.Endpoint) =>
  timestamps({ ...endpoint, settings: { ...endpoint.settings } });
const flowView = (flow: model.Flow) =>
  timestamps({ ...flow, settings: { ...flow.settings }, mappings: [...flow.mappings] });
const versionView = (version: model.MappingVersion) => ({
  ...version,
  document: { ...version.document },
  createdAt: iso(version.createdAt),
  promotedAt: version.promotedAt === null ? null : iso(version.promotedAt),
});

type ReportView = z.input<typeof PromotionResult>["report"];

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
    { config: read, schema: { params: EnvironmentParams, response: { 200: PartnerList } } },
    async (request) => ({
      items: (await config.listPartners(request.params.environment)).map(partnerView),
    }),
  );
  api.post(
    "/environments/:environment/partners",
    {
      config: write,
      schema: { params: EnvironmentParams, body: NewPartner, response: { 201: Partner } },
    },
    async (request, reply) => {
      const partner = await config.createPartner(request.params.environment, request.body);
      await audit(log, request, {
        action: "partner.create",
        environment: partner.environment,
        targetType: "partner",
        targetId: partner.id,
        details: { name: partner.name },
      });
      reply.code(201);
      return partnerView(partner);
    },
  );
  api.patch(
    "/environments/:environment/partners/:id",
    {
      config: write,
      schema: { params: EnvironmentIdParams, body: PartnerUpdate, response: { 200: Partner } },
    },
    async (request) => {
      const partner = await config.updatePartner(
        request.params.environment,
        request.params.id,
        request.body,
      );
      await audit(log, request, {
        action: "partner.update",
        environment: partner.environment,
        targetType: "partner",
        targetId: partner.id,
        details: { name: partner.name, ...fields(request.body) },
      });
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
      config: write,
      schema: {
        params: EnvironmentIdParams,
        body: NewInterchangeNumbering,
        response: { 200: InterchangeNumbering },
      },
    },
    async (request) => {
      const { partner, numbering } = await config.setNumbering(
        request.params.environment,
        request.params.id,
        request.body,
      );
      const { prefix, width, next } = numbering;
      await audit(log, request, {
        action: "partner.numbering",
        environment: partner.environment,
        targetType: "partner",
        targetId: partner.id,
        details: { name: partner.name, prefix, width, next },
      });
      return numberingView(numbering);
    },
  );

  api.get(
    "/environments/:environment/endpoints",
    { config: read, schema: { params: EnvironmentParams, response: { 200: EndpointList } } },
    async (request) => ({
      items: (await config.listEndpoints(request.params.environment)).map(endpointView),
    }),
  );
  api.post(
    "/environments/:environment/endpoints",
    {
      config: write,
      schema: { params: EnvironmentParams, body: NewEndpoint, response: { 201: Endpoint } },
    },
    async (request, reply) => {
      const endpoint = await config.createEndpoint(request.params.environment, request.body);
      await audit(log, request, {
        action: "endpoint.create",
        environment: request.params.environment,
        targetType: "endpoint",
        targetId: endpoint.id,
        details: { name: endpoint.name, kind: endpoint.kind },
      });
      reply.code(201);
      return endpointView(endpoint);
    },
  );
  api.patch(
    "/environments/:environment/endpoints/:id",
    {
      config: write,
      schema: { params: EnvironmentIdParams, body: EndpointUpdate, response: { 200: Endpoint } },
    },
    async (request) => {
      const { environment, id } = request.params;
      const endpoint = await config.updateEndpoint(environment, id, request.body);
      await audit(log, request, {
        action: "endpoint.update",
        environment,
        targetType: "endpoint",
        targetId: endpoint.id,
        details: { name: endpoint.name, ...fields(request.body) },
      });
      return endpointView(endpoint);
    },
  );

  const mappingView = async (mapping: model.Mapping) => ({
    ...mapping,
    latestVersion: await config.latestVersion(mapping.id),
    createdAt: iso(mapping.createdAt),
  });
  api.get("/mappings", { config: read, schema: { response: { 200: MappingList } } }, async () => ({
    items: await Promise.all((await config.listMappings()).map(mappingView)),
  }));
  api.post(
    "/mappings",
    { config: write, schema: { body: NewMapping, response: { 201: Mapping } } },
    async (request, reply) => {
      const mapping = await config.createMapping(request.body);
      await audit(log, request, {
        action: "mapping.create",
        environment: null,
        targetType: "mapping",
        targetId: mapping.id,
        details: { name: mapping.name },
      });
      reply.code(201);
      return mappingView(mapping);
    },
  );
  api.get(
    "/mappings/:id/versions",
    { config: read, schema: { params: IdParams, response: { 200: MappingVersionList } } },
    async (request) => ({ items: (await config.listVersions(request.params.id)).map(versionView) }),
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
        config: write,
        // A mapping version, with its fixtures, can be larger than an ordinary request.
        bodyLimit: MAPPING_VERSION_BYTES,
        schema: { params: IdParams, body: NewMappingVersion, response: { 201: MappingVersion } },
      },
      async (request, reply) => {
        const version = await config.createVersion(request.params.id, request.body.document);
        request.log.info(
          { mappingId: version.mappingId, version: version.version },
          "mapping version created",
        );
        await audit(log, request, {
          action: "mapping-version.create",
          environment: null,
          targetType: "mapping",
          targetId: version.mappingId,
          details: { version: version.version },
        });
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
    { config: read, schema: { params: EnvironmentParams, response: { 200: FlowList } } },
    async (request) => ({
      items: (await config.listFlows(request.params.environment)).map(flowView),
    }),
  );
  api.post(
    "/environments/:environment/flows",
    {
      config: write,
      schema: { params: EnvironmentParams, body: NewFlow, response: { 201: Flow } },
    },
    async (request, reply) => {
      const flow = await config.createFlow(request.params.environment, request.body);
      await audit(log, request, {
        action: "flow.create",
        environment: request.params.environment,
        targetType: "flow",
        targetId: flow.id,
        details: { name: flow.name },
      });
      reply.code(201);
      return flowView(flow);
    },
  );
  api.patch(
    "/environments/:environment/flows/:id",
    {
      config: write,
      schema: { params: EnvironmentIdParams, body: FlowUpdate, response: { 200: Flow } },
    },
    async (request) => {
      const { environment, id } = request.params;
      const flow = await config.updateFlow(environment, id, request.body);
      await audit(log, request, {
        action: "flow.update",
        environment,
        targetType: "flow",
        targetId: flow.id,
        details: { name: flow.name, ...fields(request.body) },
      });
      return flowView(flow);
    },
  );
  api.post(
    "/environments/:environment/flows/:id/promotion/check",
    {
      // It reads production's endpoints and flows: production is needed to check, as to promote.
      // The fixtures run in the translator, a few seconds each.
      config: {
        ...write,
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
      config: { ...write, environments: ["production"], timeoutMs: SLOW_ROUTE_TIMEOUT_MS },
      schema: { params: EnvironmentIdParams, response: { 200: PromotionResult } },
    },
    async (request, reply) => {
      try {
        const { flow, report } = await config.promoteFlow(
          request.params.environment,
          request.params.id,
        );
        request.log.info({ flowId: request.params.id, productionFlowId: flow.id }, "flow promoted");
        await audit(log, request, {
          action: "flow.promote",
          environment: request.params.environment,
          targetType: "flow",
          targetId: request.params.id,
          details: {
            name: flow.name,
            productionFlowId: flow.id,
            versions: flow.mappings.map((step) => `${step.mappingId}@${step.version}`),
          },
        });
        return { flow: flowView(flow), report: structuredClone(report) as ReportView };
      } catch (error) {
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
