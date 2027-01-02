import type { LibrediApi } from "@libredi/api-client";
import { z } from "zod";
import {
  changesOf,
  fitting,
  given,
  NOTHING,
  namesOf,
  pageInput,
  refusal,
  result,
  say,
  type Toolbox,
} from "../tool.ts";
import { isMasked } from "./masked.ts";

type Saved = Awaited<ReturnType<LibrediApi["getAlertSettings"]>>;
type Settings = Parameters<LibrediApi["saveAlertSettings"]>[0]["body"];

/** What is saved: the settings now, with what the call gives. */
function merged(current: Saved, patch: Partial<Settings>): Settings {
  const { environment: _, savedAt: __, ...settings } = current;
  return { ...settings, ...given(patch) } as unknown as Settings;
}

/**
 * Whether a webhook has a masked address that none of the saved ones is read with: the api keeps the
 * address of one given back as it was read, and refuses this one, which would go nowhere.
 */
function unknownUrls(settings: Settings, { channels }: Saved): boolean {
  const read = new Set(channels.flatMap((one) => (one.type === "webhook" ? [one.url] : [])));
  return (settings.channels as unknown as Saved["channels"]).some(
    (channel) => channel.type === "webhook" && isMasked(channel.url) && !read.has(channel.url),
  );
}
const UNKNOWN_URL = say`a webhook has a masked address that is none of the saved ones`;

/**
 * Until settings are saved, the worker alerts from its own file, which this server does not read and
 * which saved settings take the place of; and every alert links to the address of the console, where
 * people sign in. Both are a person's to say, once.
 */
const FIRST_SAVE = say`no settings are saved yet, and those saved take the place of the worker's file`;

// The alerts belong to the two environments of an instance, by name.
const environment = z
  .enum(["test", "production"])
  .describe("The environment, `test` or `production`.");
const testEnvironment = environment
  .default("test")
  .describe("A test environment, `test` by default. Production is refused.");

const minutes = (what: string) =>
  z
    .int()
    .min(1)
    .max(10_080)
    .nullable()
    .optional()
    .describe(what)
    .meta({ examples: [60] });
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
  .describe("Where alerts go; an empty list turns the alerts of the environment off.")
  .meta({
    examples: [[{ type: "email", to: ["edi-team@example.com"], endpoint: "alerts-smtp" }]],
  });

/** Incidents the api lists at most, each kind with its share, from its oldest. */
const MOST_INCIDENTS = 500;

/**
 * The oldest of each kind, then the second of each, and so on. The api gives them by date alone: the
 * many that wait for an acknowledgement would then fill the first pages, before the one that failed.
 */
function inTurn<T extends { readonly kind: string }>(incidents: readonly T[]): T[] {
  const places = new Map<string, number>();
  return incidents
    .map((incident) => {
      const place = places.get(incident.kind) ?? 0;
      places.set(incident.kind, place + 1);
      return { incident, place };
    })
    .sort((a, b) => a.place - b.place)
    .map(({ incident }) => incident);
}

/** What waits for a person, and who is told. */
export function registerAlertTools(tools: Toolbox): void {
  tools.read({
    name: "list_incidents",
    title: "List what waits for a person",
    description:
      "Lists the incidents of one environment now, the oldest of each kind first: messages that failed, that stay too long in a step, or that were delivered and not acknowledged in time, as the alert settings say. Each gives its incident id, the message, the partner, since when, the error, and who is on it. Start here to know whether something needs attention; then get_message for one of them.",
    input: {
      environment,
      start: z
        .int()
        .min(0)
        .max(MOST_INCIDENTS - 1)
        .default(0)
        .describe("The first incident to give, from 0."),
      limit: pageInput.limit,
    },
    run: async (input, api) => {
      const list = await api.listAlertIncidents({
        params: { environment: input.environment },
        // All of them for any page: which ones a shorter list holds depends on its length.
        query: { limit: String(MOST_INCIDENTS) },
      });
      const items = fitting(inTurn(list.items).slice(input.start, input.start + input.limit));
      const end = input.start + items.length;
      const more =
        end < list.items.length
          ? say` There are more: call again with start ${end}; resolving the oldest shortens the list.`
          : list.truncated
            ? say` There are more than the ${list.items.length} that are listed: resolve those first.`
            : NOTHING;
      return result(
        say`${items.length} incidents in ${input.environment}, the oldest of each kind first.${more}`,
        { items },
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
        .describe("The incident id, from list_incidents (not the id of the message).")
        .meta({ examples: ["cd".repeat(32)] }),
      note: z
        .string()
        .min(1)
        .max(500)
        .optional()
        .describe("What is being done about it.")
        .meta({ examples: ["Correcting the mapping of the date."] }),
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
            ? say`change nothing: someone is on this incident already`
            : say`acknowledge the incident in ${input.environment}`,
        ...(found === undefined ? {} : { details: found }),
        problems:
          found === undefined && !list.truncated
            ? [say`there is no such incident in ${input.environment} now`]
            : [],
      };
    },
    run: async (input, api) => {
      const incident = await api.acknowledgeAlertIncident({
        params: { environment: input.environment, incident: input.incident },
        body: input.note === undefined ? {} : { note: input.note },
      });
      const first = incident.acknowledged;
      const kept =
        input.note === undefined || first?.note === input.note
          ? NOTHING
          : say` It was acknowledged before: that stays, and your note is not kept.`;
      return result(
        say`Acknowledged at ${first?.at ?? say`an unknown time`} by token ${first?.tokenId ?? say`unknown`}.${kept}`,
        { value: incident },
      );
    },
  });

  tools.read({
    name: "get_alert_settings",
    title: "Read the alert settings",
    description:
      "Gives what alerts in one environment (failed messages, messages stuck in a step, missing acknowledgements, with their delays) and where alerts go. Use it to explain why an alert came or did not. No secret is given, of a webhook only where it goes, and the addresses of the mails to an admin only. `savedAt` is null when nothing was saved: the worker then alerts from its file.",
    input: { environment },
    run: async (input, api) => {
      const settings = await api.getAlertSettings({ params: { environment: input.environment } });
      const saved =
        settings.savedAt === null
          ? say`never saved: these are the defaults, and the worker alerts from its file`
          : say`saved at ${settings.savedAt}`;
      return result(say`The alert settings of ${input.environment}, ${saved}.`, {
        value: settings,
      });
    },
  });

  tools.action({
    name: "save_alert_settings",
    title: "Change the alert settings of test",
    description:
      "Changes the alert settings of a test environment. Use it when the user asks to change who is alerted, or when; the worker uses them within a minute. What is not given stays as it is; `channels`, when given, replaces all of them: read them with get_alert_settings first, and give a webhook back as you read it to keep its address. Each channel names an endpoint of the connectors, which holds the credentials: no secret is given here. Check it with send_test_alert. A person saves the first settings of an environment, and the address of the console that alerts link to; and in production, all of them.",
    input: {
      environment: testEnvironment,
      failed: z.boolean().optional().describe("Alert when a message fails."),
      stuckAfterMinutes: minutes(
        "Alert when a message stays this many minutes in a step; null, never.",
      ),
      acknowledgementWithinMinutes: minutes(
        "Alert when a delivered message has no acknowledgement after so many minutes; null, never.",
      ),
      channels: channels.optional(),
    },
    role: "admin",
    destructive: true,
    idempotent: true,
    plan: async ({ environment, ...patch }, api) => {
      const current = await api.getAlertSettings({ params: { environment } });
      const wanted = merged(current, patch as Partial<Settings>);
      const off =
        wanted.channels.length === 0 ? say`, whose alerts go nowhere: no channel` : NOTHING;
      return {
        would: say`change ${namesOf(changesOf(current, wanted))} in the alert settings of ${environment}${off}`,
        details: changesOf(current, wanted),
        problems: [
          ...(unknownUrls(wanted, current) ? [UNKNOWN_URL] : []),
          ...(current.savedAt === null ? [FIRST_SAVE] : []),
        ],
      };
    },
    run: async ({ environment, ...patch }, api) => {
      if (Object.keys(given(patch)).length === 0) {
        return refusal(
          "INVALID_ARGUMENTS",
          say`There is nothing to change.`,
          say`Give a setting, such as stuckAfterMinutes.`,
        );
      }
      const current = await api.getAlertSettings({ params: { environment } });
      const body = merged(current, patch as Partial<Settings>);
      if (current.savedAt === null) {
        return refusal(
          "PERSON_ONLY",
          say`Nothing was saved: ${FIRST_SAVE}.`,
          say`Ask a person to save them once, in the console (Alerts): who is alerted, and the address alerts link to.`,
        );
      }
      if (unknownUrls(body, current)) {
        return refusal(
          "PERSON_ONLY",
          say`Nothing was saved: ${UNKNOWN_URL}.`,
          say`Give the whole address if the user gave it to you, or leave the channel to a person.`,
        );
      }
      const saved = await api.saveAlertSettings({ params: { environment }, body });
      return result(
        say`The alert settings of ${environment} are saved. Check them with send_test_alert.`,
        { value: saved },
      );
    },
  });

  tools.action({
    name: "send_test_alert",
    title: "Send a test alert from test",
    description:
      "Sends a test alert to every channel of the alert settings saved in a test environment, within a minute. Use it once after save_alert_settings, when the user agrees: people receive it. Refused while another test alert waits, or when the saved settings have no channel.",
    input: { environment: testEnvironment },
    role: "admin",
    outside: true,
    idempotent: false,
    plan: async (input, api) => {
      const settings = await api.getAlertSettings({ params: { environment: input.environment } });
      const none = settings.savedAt === null || settings.channels.length === 0;
      return {
        would: say`send a test alert to ${settings.channels.length} channels of ${input.environment}`,
        details: settings.channels,
        problems: none ? [say`no saved settings have a channel: save_alert_settings first`] : [],
      };
    },
    run: async (input, api) => {
      const sent = await api.sendTestAlert({ params: { environment: input.environment } });
      return result(
        say`A test alert (${sent.id}) goes to ${sent.channels} channels within a minute. Ask the people who receive alerts whether it came.`,
      );
    },
  });
}
