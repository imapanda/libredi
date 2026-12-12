import type { AlertSettings } from "@libredi/alerts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { type AuditLog, audit } from "../audit/log.ts";
import { roleAllows } from "../auth/roles.ts";
import { AlertSettingsUpdate, AlertSettingsView, AlertTestResult } from "../schemas.ts";
import type { ZodTypeProvider } from "../zod.ts";
import type { AlertSettingsService } from "./service.ts";

const Params = z.strictObject({ environment: z.enum(["test", "production"]) });

/** Where a webhook goes, without its path, which is often its credential. */
function maskedUrl(url: string): string {
  try {
    return `${new URL(url).origin}/…`;
  } catch {
    return "…";
  }
}

/**
 * The settings without the secrets of the webhooks: those are written, never read back. Only an
 * administrator, who may change them, reads the whole address of a webhook (#149).
 */
export function settingsView(
  settings: AlertSettings,
  admin: boolean,
): z.input<typeof AlertSettingsView> {
  return {
    ...settings,
    channels: settings.channels.map((channel) =>
      channel.type === "email"
        ? { type: "email" as const, to: [...channel.to] }
        : {
            type: "webhook" as const,
            url: admin ? channel.url : maskedUrl(channel.url),
            secretSet: channel.secret !== "",
          },
    ),
  };
}

/** Anyone signed in reads what alerts; administrators change it and send a test. */
export function registerAlertRoutes(
  app: FastifyInstance,
  alerts: AlertSettingsService,
  log: AuditLog,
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
        await alerts.get(request.params.environment),
        request.token !== null && roleAllows(request.token.role, "admin"),
      ),
  );

  api.put(
    "/environments/:environment/alert-settings",
    {
      config: { access: "admin" },
      schema: { params: Params, body: AlertSettingsUpdate, response: { 200: AlertSettingsView } },
    },
    async (request, reply) => {
      const saved = await alerts.save(request.params.environment, request.body);
      // JSON, never HTML: the saved settings echo what was sent.
      reply.header("content-type", "application/json; charset=utf-8");
      request.log.info(
        { environment: saved.environment, channels: saved.channels.length },
        "alert settings saved",
      );
      // What alerts and how many channels; not the addresses or URLs.
      await audit(log, request, {
        action: "alert-settings.save",
        environment: saved.environment,
        targetType: "alert-settings",
        targetId: saved.environment,
        details: {
          failed: saved.failed,
          stuckAfterMinutes: saved.stuckAfterMinutes,
          acknowledgementWithinMinutes: saved.acknowledgementWithinMinutes,
          emailChannels: saved.channels.filter((channel) => channel.type === "email").length,
          webhookChannels: saved.channels.filter((channel) => channel.type === "webhook").length,
        },
      });
      return settingsView(saved, true);
    },
  );

  api.post(
    "/environments/:environment/alert-settings/test",
    { config: { access: "admin" }, schema: { params: Params, response: { 202: AlertTestResult } } },
    async (request, reply) => {
      const sent = await alerts.sendTest(request.params.environment);
      request.log.info({ alertId: sent.id, channels: sent.channels }, "test alert handed over");
      await audit(log, request, {
        action: "alert-settings.test",
        environment: request.params.environment,
        targetType: "alert-settings",
        targetId: request.params.environment,
        details: { alertId: sent.id, channels: sent.channels },
      });
      reply.code(202);
      return sent;
    },
  );
}
