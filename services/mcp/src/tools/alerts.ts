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
import { isMasked, maskedUrl } from "./masked.ts";

type Saved = Awaited<ReturnType<LibrediApi["getAlertSettings"]>>;
type Settings = Parameters<LibrediApi["saveAlertSettings"]>[0]["body"];

const masked = <T extends Pick<Saved, "channels">>(settings: T): T => ({
  ...settings,
  channels: settings.channels.map((channel) =>
    channel.type === "webhook" ? { ...channel, url: maskedUrl(channel.url) } : channel,
  ),
});

/** What is saved: the settings now, with what the call gives. */
function merged(current: Saved, patch: Partial<Settings>): Settings {
  const { environment: _, savedAt: __, ...settings } = current;
  const channels = patch.channels as Saved["channels"] | undefined;
  return {
    ...settings,
    ...given(patch),
    // A webhook given back as it was read keeps its address, its own: each is read differently.
    channels: (channels ?? settings.channels).map((channel) => {
      if (channel.type !== "webhook") return channel;
      const same = settings.channels.find(
        (now) => now.type === "webhook" && maskedUrl(now.url) === channel.url,
      );
      return same?.type === "webhook" ? { ...channel, url: same.url } : channel;
    }),
  } as unknown as Settings;
}

/** A webhook whose address is a masked one of no channel: it would be sent nowhere. */
const unknownUrls = (settings: Settings) =>
  (settings.channels as unknown as Saved["channels"]).some(
    (channel) => channel.type === "webhook" && isMasked(channel.url),
  );
const UNKNOWN_URL = say`a webhook has a masked address that is none of the saved ones`;

/**
 * Whether a first save would lose what alerts today: until settings are saved, the worker alerts from
 * its own file, which this server does not read and which saved settings take the place of.
 */
const losesFile = (current: Saved, patch: Partial<Settings>) =>
  current.savedAt === null && (patch.channels === undefined || patch.consoleUrl === undefined);
const FIRST_SAVE = say`no settings are saved yet, and those saved take the place of the worker's file: channels and consoleUrl are both needed`;

/** As the api checks it (packages/alerts), so that a dry run says what the call would. */
function consoleProblem(address: string): boolean {
  const url = URL.parse(address);
  if (url === null || !["http:", "https:"].includes(url.protocol)) return true;
  return url.search !== "" || url.hash !== "";
}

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

/** What waits for a person, and who is told. */
export function registerAlertTools(tools: Toolbox): void {
  tools.read({
    name: "list_incidents",
    title: "List what waits for a person",
    description:
      "Lists the incidents of one environment now, oldest first: messages that failed, that stay too long in a step, or that were delivered and not acknowledged in time, as the alert settings say. Each gives its incident id, the message, the partner, since when, the error, and who is on it. Start here to know whether something needs attention; then get_message for one of them.",
    input: {
      environment,
      start: z.int().min(0).max(400).default(0).describe("The first incident to give, from 0."),
      limit: pageInput.limit,
    },
    run: async (input, api) => {
      const list = await api.listAlertIncidents({
        params: { environment: input.environment },
        // The API gives them from the oldest: the page, and those before it.
        query: { limit: String(input.start + input.limit) },
      });
      const items = fitting(list.items.slice(input.start));
      const end = input.start + items.length;
      const more =
        list.truncated || end < list.items.length
          ? say` There are more: call again with start ${end}; resolving the oldest shortens the list.`
          : NOTHING;
      return result(say`${items.length} incidents in ${input.environment}, oldest first.${more}`, {
        items,
      });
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
      "Gives what alerts in one environment (failed messages, messages stuck in a step, missing acknowledgements, with their delays) and where alerts go. Use it to explain why an alert came or did not. No secret is given, and of a webhook only where it goes. `savedAt` is null when nothing was saved: the worker then alerts from its file.",
    input: { environment },
    run: async (input, api) => {
      const settings = await api.getAlertSettings({ params: { environment: input.environment } });
      const saved =
        settings.savedAt === null
          ? say`never saved: these are the defaults, and the worker alerts from its file`
          : say`saved at ${settings.savedAt}`;
      return result(say`The alert settings of ${input.environment}, ${saved}.`, {
        value: masked(settings),
      });
    },
  });

  tools.action({
    name: "save_alert_settings",
    title: "Change the alert settings of test",
    description:
      "Changes the alert settings of a test environment. Use it when the user asks to change who is alerted, or when; the worker uses them within a minute. What is not given stays as it is, once settings were saved: the first time, `channels` and `consoleUrl` are needed, for they take the place of the worker's file. `channels`, when given, replaces all of them: read them with get_alert_settings first, and give a webhook back as you read it to keep its address. Each channel names an endpoint of the connectors, which holds the credentials: no secret is given here. Check it with send_test_alert. In production a person saves them, in the console.",
    input: {
      environment: testEnvironment,
      failed: z.boolean().optional().describe("Alert when a message fails."),
      stuckAfterMinutes: minutes(
        "Alert when a message stays this many minutes in a step; null, never.",
      ),
      acknowledgementWithinMinutes: minutes(
        "Alert when a delivered message has no acknowledgement after so many minutes; null, never.",
      ),
      consoleUrl: z
        .string()
        .min(1)
        .max(2000)
        .optional()
        .describe("The address of the console, which alerts link to.")
        .meta({ examples: ["https://edi.example.com"] }),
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
        details: changesOf(masked(current), masked(wanted as unknown as Saved)),
        problems: [
          ...(unknownUrls(wanted) ? [UNKNOWN_URL] : []),
          ...(losesFile(current, patch as Partial<Settings>) ? [FIRST_SAVE] : []),
          ...(consoleProblem(wanted.consoleUrl)
            ? [say`consoleUrl is an http or https address, without a query or a fragment`]
            : []),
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
      if (losesFile(current, patch as Partial<Settings>)) {
        return refusal(
          "INVALID_ARGUMENTS",
          say`Nothing was saved: ${FIRST_SAVE}.`,
          say`Ask the user who is alerted today, and give channels and consoleUrl too.`,
        );
      }
      if (unknownUrls(body)) {
        return refusal(
          "PERSON_ONLY",
          say`Nothing was saved: ${UNKNOWN_URL}.`,
          say`Give the whole address if the user gave it to you, or leave the channel to a person.`,
        );
      }
      const saved = await api.saveAlertSettings({ params: { environment }, body });
      return result(
        say`The alert settings of ${environment} are saved. Check them with send_test_alert.`,
        { value: masked(saved) },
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
        details: masked(settings).channels,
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
