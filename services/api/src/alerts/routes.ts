import type { AlertSettings } from "@libredi/alerts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { AlertSettingsUpdate, AlertSettingsView, AlertTestResult } from "../schemas.ts";
import type { ZodTypeProvider } from "../zod.ts";
import type { AlertSettingsService } from "./service.ts";

const Params = z.strictObject({ environment: z.enum(["test", "production"]) });

/** The settings without the secrets of the webhooks: those are written, never read back. */
export function settingsView(settings: AlertSettings): z.input<typeof AlertSettingsView> {
  return {
    ...settings,
    channels: settings.channels.map((channel) =>
      channel.type === "email"
        ? { type: "email" as const, to: [...channel.to] }
        : { type: "webhook" as const, url: channel.url, secretSet: channel.secret !== "" },
    ),
  };
}

/** Anyone signed in reads what alerts; administrators change it and send a test. */
export function registerAlertRoutes(app: FastifyInstance, alerts: AlertSettingsService): void {
  const api = app.withTypeProvider<ZodTypeProvider>();

  api.get(
    "/environments/:environment/alert-settings",
    {
      config: { access: "viewer" },
      schema: { params: Params, response: { 200: AlertSettingsView } },
    },
    async (request) => settingsView(await alerts.get(request.params.environment)),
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
      return settingsView(saved);
    },
  );

  api.post(
    "/environments/:environment/alert-settings/test",
    { config: { access: "admin" }, schema: { params: Params, response: { 202: AlertTestResult } } },
    async (request, reply) => {
      const sent = await alerts.sendTest(request.params.environment);
      request.log.info({ alertId: sent.id, channels: sent.channels }, "test alert handed over");
      reply.code(202);
      return sent;
    },
  );
}
