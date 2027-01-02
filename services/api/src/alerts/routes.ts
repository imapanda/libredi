import type { AlertSettings } from "@libredi/alerts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { type AuditLog, audit, audited } from "../audit/log.ts";
import { byAssistant } from "../audit/mcp.ts";
import { roleAllows } from "../auth/roles.ts";
import { digestedUrl, isMasked, maskedUrl } from "../masked.ts";
import { sendProblem } from "../problem.ts";
import {
  AlertAcknowledge,
  AlertIncident,
  AlertIncidentList,
  AlertSettingsUpdate,
  AlertSettingsView,
  AlertTestResult,
} from "../schemas.ts";
import type { ZodTypeProvider } from "../zod.ts";
import type { AlertIncidentItem, AlertIncidentService } from "./incidents.ts";
import type { AlertSettingsService } from "./service.ts";

const Params = z.strictObject({ environment: z.enum(["test", "production"]) });

/** The domain of an email address: who is told is for the administrators (#469). */
const maskedAddress = (address: string) => `…${address.slice(address.lastIndexOf("@"))}`;

/**
 * The settings as the api answers them: each channel with its endpoint, and no secret. Only an
 * administrator, who may change them, reads the whole address of a webhook (#149) and those of the
 * people an email goes to (#469). An assistant reads for the model of its user: where a webhook goes,
 * with what tells two of them apart, whatever its role (ADR 8).
 */
export function settingsView(
  saved: { settings: AlertSettings; savedAt: Date | null },
  admin: boolean,
  assistant = false,
): z.input<typeof AlertSettingsView> {
  const { settings } = saved;
  return {
    ...settings,
    channels: settings.channels.map((channel) =>
      channel.type === "email"
        ? {
            type: "email" as const,
            to: admin ? [...channel.to] : [...new Set(channel.to.map(maskedAddress))],
            endpoint: channel.endpoint ?? "",
          }
        : {
            type: "webhook" as const,
            url: !admin
              ? maskedUrl(channel.url)
              : assistant
                ? digestedUrl(channel.url)
                : channel.url,
            endpoint: channel.endpoint ?? "",
          },
    ),
    savedAt: saved.savedAt === null ? null : saved.savedAt.toISOString(),
  };
}

const Limit = z.string().regex(/^(?:[1-4][0-9]{2}|[1-9][0-9]?|500)$/);
const DEFAULT_LIMIT = 100;

const incidentView = (item: AlertIncidentItem): z.input<typeof AlertIncident> => ({
  ...item,
  since: item.since.toISOString(),
  acknowledged:
    item.acknowledged === null
      ? null
      : { ...item.acknowledged, at: item.acknowledged.at.toISOString() },
});

/** Anyone signed in reads what alerts; administrators change it and send a test. */
export function registerAlertRoutes(
  app: FastifyInstance,
  alerts: AlertSettingsService,
  log: AuditLog,
  incidents: AlertIncidentService,
): void {
  const api = app.withTypeProvider<ZodTypeProvider>();

  api.get(
    "/environments/:environment/alert-settings",
    {
      config: { access: "viewer" },
      schema: { params: Params, response: { 200: AlertSettingsView } },
    },
    async (request) =>
      settingsView(
        await alerts.view(request.params.environment),
        request.token !== null && roleAllows(request.token.role, "admin"),
        byAssistant(request),
      ),
  );

  api.put(
    "/environments/:environment/alert-settings",
    {
      config: { access: "admin", assistant: true },
      schema: { params: Params, body: AlertSettingsUpdate, response: { 200: AlertSettingsView } },
    },
    async (request, reply) => {
      const { expectedSavedAt, ...given } = request.body;
      let input = given;
      let expected = expectedSavedAt == null ? expectedSavedAt : new Date(expectedSavedAt);
      if (byAssistant(request)) {
        const now = await alerts.view(request.params.environment);
        // The first ones take the place of the worker's file, and people sign in where alerts link to.
        if (now.savedAt === null || now.settings.consoleUrl !== given.consoleUrl) {
          return sendProblem(request, reply, 403, {
            detail:
              "The first alert settings of an environment, and the address of the console that alerts link to, are a person's to save.",
          });
        }
        // What a person saves between this reading and the saving is not lost: a conflict (409).
        if (expected === undefined) expected = now.savedAt;
        // A webhook given back as it was read keeps its address, its own: each is read differently.
        const saved = new Map(
          now.settings.channels.flatMap((channel) =>
            channel.type === "webhook" ? [[digestedUrl(channel.url), channel.url]] : [],
          ),
        );
        input = {
          ...given,
          channels: given.channels.map((channel) =>
            channel.type === "webhook"
              ? { ...channel, url: saved.get(channel.url) ?? channel.url }
              : channel,
          ) as typeof given.channels,
        };
        if (input.channels.some((channel) => channel.type === "webhook" && isMasked(channel.url))) {
          return sendProblem(request, reply, 400, {
            detail:
              "A webhook has a masked address (it ends with “…” and a digest) that is none of the saved ones: give the whole address, or the one read.",
          });
        }
      }
      const result = await audited(
        log,
        request,
        () => alerts.save(request.params.environment, input, expected),
        ({ settings: saved }) => ({
          action: "alert-settings.save",
          environment: saved.environment,
          targetType: "alert-settings",
          targetId: saved.environment,
          // What alerts and how many channels; not the addresses or URLs.
          details: {
            failed: saved.failed,
            stuckAfterMinutes: saved.stuckAfterMinutes,
            acknowledgementWithinMinutes: saved.acknowledgementWithinMinutes,
            emailChannels: saved.channels.filter((channel) => channel.type === "email").length,
            webhookChannels: saved.channels.filter((channel) => channel.type === "webhook").length,
            // Where the alerts now go and where they link to, without an address or a URL's path:
            // the endpoints of the connectors that send them, and the host of the console.
            endpoints: [...new Set(saved.channels.map((channel) => channel.endpoint ?? ""))],
            consoleHost: new URL(saved.consoleUrl).host,
          },
        }),
      );
      const saved = result.settings;
      // JSON, never HTML: the saved settings echo what was sent.
      reply.header("content-type", "application/json; charset=utf-8");
      request.log.info(
        { environment: saved.environment, channels: saved.channels.length },
        "alert settings saved",
      );
      return settingsView(result, true, byAssistant(request));
    },
  );

  api.post(
    "/environments/:environment/alert-settings/test",
    {
      config: { access: "admin", assistant: true },
      schema: { params: Params, response: { 202: AlertTestResult } },
    },
    async (request, reply) => {
      const { environment } = request.params;
      const sent = await audited(
        log,
        request,
        () => alerts.sendTest(environment),
        ({ id, channels }) => ({
          action: "alert-settings.test",
          environment,
          targetType: "alert-settings",
          targetId: environment,
          details: { alertId: id, channels },
        }),
      );
      request.log.info(
        { alertId: sent.id, channels: sent.channels },
        "test alert asked: the next sweep sends it",
      );
      reply.code(202);
      return sent;
    },
  );

  api.get(
    "/environments/:environment/alerts",
    {
      config: { access: "viewer" },
      schema: {
        params: Params,
        querystring: z.strictObject({ limit: Limit.optional() }),
        response: { 200: AlertIncidentList },
      },
    },
    async (request) => {
      const limit = request.query.limit === undefined ? DEFAULT_LIMIT : Number(request.query.limit);
      const { items, truncated } = await incidents.list(request.params.environment, limit);
      return { items: items.map(incidentView), truncated };
    },
  );

  // Decided for #98 on 2026-12-04, as for replays: operators in test, admins of production there.
  api.post(
    "/environments/:environment/alerts/:incident/acknowledge",
    {
      config: { access: "operator", assistant: true },
      schema: {
        params: z.strictObject({
          environment: Params.shape.environment,
          incident: z.string().regex(/^[0-9a-f]{64}$/),
        }),
        body: AlertAcknowledge,
        response: { 200: AlertIncident, 201: AlertIncident },
      },
    },
    async (request, reply) => {
      const { environment, incident } = request.params;
      const role = request.token?.role ?? "viewer";
      if (environment === "production" && !roleAllows(role, "admin")) {
        // Refused, and recorded as such, as a refused replay is.
        await audit(log, request, {
          action: "alert.acknowledge",
          environment,
          targetType: "incident",
          targetId: incident,
          outcome: "refused",
          details: { incident, refusal: "role" },
        });
        return sendProblem(request, reply, 403, {
          detail: `An incident of production is acknowledged by an admin of production; the token has the ${role} role.`,
        });
      }
      const note = request.body.note ?? null;
      const done = await audited(
        log,
        request,
        () =>
          incidents.acknowledge(environment, incident, { tokenId: request.token?.id ?? "", note }),
        // Once: acknowledged before, nothing is changed.
        (done) =>
          done?.created
            ? {
                action: "alert.acknowledge",
                environment,
                targetType: "message",
                targetId: done.item.messageId,
                details: { incident, kind: done.item.kind, note },
              }
            : undefined,
      );
      if (done === undefined) {
        return sendProblem(request, reply, 404, {
          detail: "There is no such incident in this environment now.",
        });
      }
      reply.code(done.created ? 201 : 200);
      return incidentView(done.item);
    },
  );
}
