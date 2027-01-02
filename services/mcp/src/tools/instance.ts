import { z } from "zod";
import {
  cursorInput,
  cursorPage,
  environment,
  given,
  itemId,
  listed,
  NOTHING,
  pageInput,
  pageOf,
  result,
  say,
  type Toolbox,
} from "../tool.ts";

const day = (what: string) =>
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional()
    .describe(what)
    .meta({ examples: ["2030-10-01"] });

/** What this connection may do, and what the instance did. */
export function registerInstanceTools(tools: Toolbox): void {
  tools.read({
    name: "get_connection",
    title: "What this connection may do",
    description:
      "Gives the API token of this connection (its name, role, environments and expiry) and the environments of the instance, with which one is production. Use it first when you do not know what you may do, or after a refusal. `viewer` reads; `operator` also tries, sends and replays in test; `admin` also changes the configuration of test and reads the audit log, the tokens and the usage. Whatever the role, nothing is changed in production through this server.",
    input: {},
    run: async (_input, api) => {
      const token = await api.getCurrentToken();
      const { items } = await api.listEnvironments();
      const other = token.assistant
        ? NOTHING
        : say` This token was not made for an assistant: tell the user that one which is can do no more than these tools, whatever calls with it.`;
      return result(say`Role ${token.role}, environments: ${listed(token.environments)}.${other}`, {
        value: { token, environments: items },
      });
    },
  });

  tools.read({
    name: "list_tokens",
    title: "List the API tokens",
    description:
      "Lists the API tokens of the instance, a page at a time: id, name, role, environments, when each was created, expires, was revoked or retires. Never a secret. Use it to find the tokens that expire soon, or who a token id of the audit log is. Needs the admin role. Tokens are created, rotated and revoked by a person, in the console: no tool does it.",
    input: pageInput,
    run: async (input, api) => {
      const page = pageOf((await api.listTokens()).items, input, say`tokens`);
      return result(page.said, { items: page.items });
    },
  });

  tools.read({
    name: "list_audit_log",
    title: "Read the audit log",
    description:
      "Lists who changed what and when, newest first, a page at a time: configuration, promotions (refused ones too), replays, alert settings, tokens, and every call made through this server (`mcp.call`). Use it to find what changed before something stopped working: filter by action, environment or token. Needs the admin role. The answer says the `cursor` of the next page.",
    input: {
      action: z
        .string()
        .regex(/^[a-z-]+\.[a-z-]+$/)
        .max(64)
        .optional()
        .describe("Only this action, such as `partner.update`, `message.replay` or `mcp.call`.")
        .meta({ examples: ["flow.promote", "flow.update"] }),
      tokenId: itemId(
        "Only what this token did (its id, from list_tokens).",
        "0123456789abcdef",
      ).optional(),
      environment: environment.optional(),
      via: z
        .enum(["api", "console", "mcp"])
        .optional()
        .describe("How the action came; `mcp` is this server."),
      limit: z.int().min(1).max(100).default(50).describe("Entries per page, 50 by default."),
      cursor: cursorInput,
    },
    run: async ({ limit, ...filter }, api) => {
      const page = await api.listAuditEntries({
        query: { ...(given(filter) as object), limit: String(limit) },
      });
      return cursorPage(page, say`entries`);
    },
  });

  tools.read({
    name: "get_usage",
    title: "Read the usage counters",
    description:
      "Gives what the instance did per day (UTC), environment and direction: files received, duplicates, messages delivered and failed, bytes archived; with the totals of the period, the last 30 days by default. Use it for volumes over time, not for what fails now, which message_statistics counts. Needs the admin role.",
    input: {
      from: day("First day."),
      to: day("Last day; 366 days at most."),
      ...pageInput,
    },
    run: async ({ from, to, ...page }, api) => {
      const usage = await api.getUsage({ query: given({ from, to }) });
      const rows = pageOf(usage.rows, page, say`rows`);
      return result(say`From ${usage.from} to ${usage.to}. ${rows.said}`, {
        value: { totals: usage.totals, rows: rows.items },
      });
    },
  });
}
