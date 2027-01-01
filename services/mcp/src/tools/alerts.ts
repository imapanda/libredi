import type { LibrediApi } from "@libredi/api-client";
import { z } from "zod";
import { changesOf, json, result, type Toolbox, untrusted } from "../tool.ts";

type Settings = Parameters<LibrediApi["saveAlertSettings"]>[0]["body"];

// The alerts belong to the two environments of an instance, by name.
const environment = z
  .enum(["test", "production"])
  .describe("The environment, `test` or `production`.");
const testEnvironment = environment
  .default("test")
  .describe("A test environment, `test` by default. Production is refused.");

const minutes = (what: string) => z.int().min(1).max(10_080).nullable().describe(what);
const endpoint = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,62}$/)
  .describe("The endpoint of the connectors that sends it, by name, such as `alerts-smtp`.");

const channels = z
  .array(
    z.discriminatedUnion("type", [
      z.strictObject({
        type: z.literal("email"),
        to: z.array(z.string().min(3).max(254)).min(1).max(20),
        endpoint,
      }),
      z.strictObject({ type: z.literal("webhook"), url: z.string().min(1).max(2000), endpoint }),
    ]),
  )
  .max(10)
  .describe(
    'Where alerts go, such as [{"type": "email", "to": ["edi-team@example.com"], "endpoint": "alerts-smtp"}]; an empty list turns the alerts of the environment off.',
  );

/** What waits for a person, and who is told. */
export function registerAlertTools(tools: Toolbox): void {
  tools.read({
    name: "list_incidents",
    title: "List what waits for a person",
    description:
      "Lists the incidents of one environment now, oldest first: messages that failed, that stay too long in a step, or that were delivered and not acknowledged in time, as the alert settings say. Each gives its incident id, the message, the partner, since when, the error, and who is on it. Start here to know whether something needs attention; then get_message for one of them.",
    input: {
      environment,
      limit: z.int().min(1).max(100).default(50).describe("Incidents to give, 50 by default."),
    },
    run: async (input, api) => {
      const list = await api.listAlertIncidents({
        params: { environment: input.environment },
        query: { limit: String(input.limit) },
      });
      const more = list.truncated
        ? " There are more: the oldest are given; resolve them, or raise limit (100 at most)."
        : "";
      return result(
        `${list.items.length} incidents in ${input.environment}.${more}\n${untrusted(json(list.items))}`,
      );
    },
  });

  tools.action({
    name: "acknowledge_incident",
    title: 'Say "I am on it" for an incident, in test',
    description:
      "Records that the token of this connection is on an incident of a test environment, with a note, so that the team knows. Use it when the user asks you to handle an incident. It resolves nothing and does not stop the alerts. The same incident acknowledged again keeps its first acknowledgement. In production a person does it.",
    input: {
      environment: testEnvironment,
      incident: z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .describe("The incident id, from list_incidents (not the id of the message)."),
      note: z.string().min(1).max(500).optional().describe("What is being done about it."),
    },
    role: "operator",
    idempotent: true,
    plan: async (input, api) => {
      const list = await api.listAlertIncidents({
        params: { environment: input.environment },
        query: { limit: "500" },
      });
      const found = list.items.find((item) => item.incident === input.incident);
      return {
        would:
          found !== undefined && found.acknowledged !== null
            ? "change nothing: someone is on this incident already"
            : `acknowledge the incident in ${input.environment}`,
        ...(found === undefined ? {} : { details: found }),
        problems:
          found === undefined && !list.truncated
            ? [`there is no such incident in ${input.environment} now`]
            : [],
      };
    },
    run: async (input, api) => {
      const incident = await api.acknowledgeAlertIncident({
        params: { environment: input.environment, incident: input.incident },
        body: input.note === undefined ? {} : { note: input.note },
      });
      return result(
        `Acknowledged at ${incident.acknowledged?.at ?? "an unknown time"} by token ${incident.acknowledged?.tokenId ?? "unknown"}.\n${untrusted(json(incident))}`,
      );
    },
  });

  tools.read({
    name: "get_alert_settings",
    title: "Read the alert settings",
    description:
      "Gives what alerts in one environment (failed messages, messages stuck in a step, missing acknowledgements, with their delays) and where alerts go. Use it to explain why an alert came or did not. No secret is given; the whole address of a webhook is for an admin only. `savedAt` is null when nothing was saved: the worker then alerts from its file.",
    input: { environment },
    run: async (input, api) =>
      result(
        untrusted(json(await api.getAlertSettings({ params: { environment: input.environment } }))),
      ),
  });

  tools.action({
    name: "save_alert_settings",
    title: "Save the alert settings of test",
    description:
      "Replaces the alert settings of a test environment, all of them: read them with get_alert_settings first and give every field. The worker uses them within a minute. Use it when the user asks to change who is alerted, or when. Each channel names an endpoint of the connectors, which holds the credentials: no secret is given here. Check it with send_test_alert. In production a person saves them, in the console.",
    input: {
      environment: testEnvironment,
      failed: z.boolean().describe("Alert when a message fails."),
      stuckAfterMinutes: minutes("Alert when a message stays this long in a step; null, never."),
      acknowledgementWithinMinutes: minutes(
        "Alert when a delivered message has no acknowledgement after this long; null, never.",
      ),
      consoleUrl: z
        .string()
        .min(1)
        .max(2000)
        .describe("The address of the console, which alerts link to."),
      channels,
    },
    role: "admin",
    idempotent: true,
    plan: async ({ environment, ...wanted }, api) => {
      const current = await api.getAlertSettings({ params: { environment } });
      const changes = changesOf(current, wanted);
      return {
        would: `change ${Object.keys(changes).length === 0 ? "nothing" : Object.keys(changes).join(", ")} in the alert settings of ${environment}${wanted.channels.length === 0 ? ", whose alerts would be off: there is no channel" : ""}`,
        details: changes,
      };
    },
    run: async ({ environment, ...wanted }, api) => {
      const saved = await api.saveAlertSettings({
        params: { environment },
        body: wanted as unknown as Settings,
      });
      return result(
        `The alert settings of ${environment} are saved. Check them with send_test_alert.\n${untrusted(json(saved))}`,
      );
    },
  });

  tools.action({
    name: "send_test_alert",
    title: "Send a test alert from test",
    description:
      "Sends a test alert to every channel of the alert settings saved in a test environment, within a minute. People receive it: use it once, after save_alert_settings, when the user agrees. Refused while another test alert waits, or when the saved settings have no channel.",
    input: { environment: testEnvironment },
    role: "admin",
    outside: true,
    idempotent: false,
    plan: async (input, api) => {
      const settings = await api.getAlertSettings({ params: { environment: input.environment } });
      const none = settings.savedAt === null || settings.channels.length === 0;
      return {
        would: `send a test alert to ${settings.channels.length} channels of ${input.environment}`,
        details: settings.channels,
        problems: none ? ["no saved settings have a channel: save_alert_settings first"] : [],
      };
    },
    run: async (input, api) => {
      const sent = await api.sendTestAlert({ params: { environment: input.environment } });
      return result(
        `A test alert (${sent.id}) goes to ${sent.channels} channels within a minute. Ask the people who receive alerts whether it came.`,
      );
    },
  });
}
