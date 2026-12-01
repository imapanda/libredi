import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { sendProblem } from "../problem.ts";
import {
  Endpoint,
  EndpointList,
  EndpointUpdate,
  EnvironmentList,
  Flow,
  FlowList,
  FlowUpdate,
  Mapping,
  MappingList,
  MappingVersion,
  MappingVersionList,
  NewEndpoint,
  NewFlow,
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
import { type ConfigurationService, PromotionRefused } from "./service.ts";

const iso = (date: Date) => date.toISOString();
const timestamps = <T extends { createdAt: Date; updatedAt: Date }>(value: T) => ({
  ...value,
  createdAt: iso(value.createdAt),
  updatedAt: iso(value.updatedAt),
});
const partnerView = (partner: model.Partner) =>
  timestamps({ ...partner, identifiers: [...partner.identifiers] });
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

/** Configuration: anyone signed in reads it, administrators change it. */
export function registerConfigurationRoutes(
  app: FastifyInstance,
  config: ConfigurationService,
): void {
  const api = app.withTypeProvider<ZodTypeProvider>();
  const read = { access: "viewer" } as const;
  const write = { access: "admin" } as const;

  api.get(
    "/environments",
    { config: read, schema: { response: { 200: EnvironmentList } } },
    () => ({
      items: [...config.environments()],
    }),
  );

  api.get("/partners", { config: read, schema: { response: { 200: PartnerList } } }, async () => ({
    items: (await config.listPartners()).map(partnerView),
  }));
  api.post(
    "/partners",
    { config: write, schema: { body: NewPartner, response: { 201: Partner } } },
    async (request, reply) => {
      reply.code(201);
      return partnerView(await config.createPartner(request.body));
    },
  );
  api.patch(
    "/partners/:id",
    {
      config: write,
      schema: { params: IdParams, body: PartnerUpdate, response: { 200: Partner } },
    },
    async (request) => partnerView(await config.updatePartner(request.params.id, request.body)),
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
      reply.code(201);
      return endpointView(await config.createEndpoint(request.params.environment, request.body));
    },
  );
  api.patch(
    "/environments/:environment/endpoints/:id",
    {
      config: write,
      schema: { params: EnvironmentIdParams, body: EndpointUpdate, response: { 200: Endpoint } },
    },
    async (request) =>
      endpointView(
        await config.updateEndpoint(request.params.environment, request.params.id, request.body),
      ),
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
      reply.code(201);
      return mappingView(await config.createMapping(request.body));
    },
  );
  api.get(
    "/mappings/:id/versions",
    { config: read, schema: { params: IdParams, response: { 200: MappingVersionList } } },
    async (request) => ({ items: (await config.listVersions(request.params.id)).map(versionView) }),
  );
  api.post(
    "/mappings/:id/versions",
    {
      config: write,
      // A mapping with its fixtures can be larger than an ordinary request.
      bodyLimit: 5 * 1024 * 1024,
      schema: { params: IdParams, body: NewMappingVersion, response: { 201: MappingVersion } },
    },
    async (request, reply) => {
      const version = await config.createVersion(request.params.id, request.body.document);
      request.log.info(
        { mappingId: version.mappingId, version: version.version },
        "mapping version created",
      );
      reply.code(201);
      return versionView(version);
    },
  );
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
      reply.code(201);
      return flowView(await config.createFlow(request.params.environment, request.body));
    },
  );
  api.patch(
    "/environments/:environment/flows/:id",
    {
      config: write,
      schema: { params: EnvironmentIdParams, body: FlowUpdate, response: { 200: Flow } },
    },
    async (request) =>
      flowView(
        await config.updateFlow(request.params.environment, request.params.id, request.body),
      ),
  );
  api.post(
    "/environments/:environment/flows/:id/promotion/check",
    {
      config: write,
      schema: { params: EnvironmentIdParams, response: { 200: PromotionReport } },
    },
    async (request) =>
      structuredClone(
        await config.checkPromotion(request.params.environment, request.params.id),
      ) as ReportView,
  );
  api.post(
    "/environments/:environment/flows/:id/promotion",
    { config: write, schema: { params: EnvironmentIdParams, response: { 200: PromotionResult } } },
    async (request, reply) => {
      try {
        const { flow, report } = await config.promoteFlow(
          request.params.environment,
          request.params.id,
        );
        request.log.info({ flowId: request.params.id, productionFlowId: flow.id }, "flow promoted");
        return { flow: flowView(flow), report: structuredClone(report) as ReportView };
      } catch (error) {
        if (!(error instanceof PromotionRefused)) throw error;
        request.log.info(
          { flowId: request.params.id, problems: error.report.problems },
          "promotion refused",
        );
        return sendProblem(request, reply, 422, {
          detail:
            "The flow cannot be promoted: a fixture fails, a field has low confidence, or production lacks what it needs. See promotion.",
          promotion: structuredClone(error.report) as ReportView,
        });
      }
    },
  );
}
