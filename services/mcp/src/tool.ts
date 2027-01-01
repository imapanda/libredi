import { ApiError, type LibrediApi } from "@libredi/api-client";
import {
  asData,
  fits,
  join,
  jsonText,
  listed,
  NOTHING,
  type Said,
  say,
  untrusted,
} from "@libredi/mcp-text";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { argumentProblems, needsOf } from "./arguments.ts";
import { operationsOf, restrictedTo, type ToolName } from "./permissions.ts";
import { referenceText, type Topic } from "./reference.ts";

export { join, jsonText as json, listed, NOTHING, type Said, say } from "@libredi/mcp-text";

/*
 * What every tool of the remote MCP server is made of: its answers, a page of a long list or of a
 * long text, and the two kinds of tools. A read tool reads; an action tool acts in a test
 * environment (ADR 8: the api refuses an assistant's change of production) and can say first what
 * it would do (`dry_run`).
 *
 * An answer is a sentence of this server (`say`), then data: whatever comes from the API goes in the
 * data, between the markers of @libredi/mcp-text, and a tool has no other way to answer. An error has
 * a code that does not change, and says what to do next.
 */

/** What a tool gives back: text for the assistant, and whether it is an error. */
export interface ToolResult {
  [key: string]: unknown;
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

/**
 * What an answer gives after its sentence. From outside this server: a value, the items of a list,
 * or a text as it is, between markers. Libredi's own: a topic of the reference, by its name.
 */
export type Data =
  | { readonly value: unknown; readonly max?: number }
  | { readonly items: readonly unknown[] }
  | { readonly text: string }
  | { readonly reference: Topic };

/** Characters of the data of an answer about something else: a change, a dry run. */
export const SHOWN = 20_000;

/** Characters kept of a name or an error in the item of a list. */
const ITEM_TEXT = 1000;

function shownData(data: Data | undefined): string {
  if (data === undefined) return "";
  if ("reference" in data) return `\n${referenceText(data.reference)}`;
  if ("text" in data) return `\n${untrusted(data.text)}`;
  if ("items" in data) return `\n${asData(data.items, { most: ITEM_TEXT })}`;
  return `\n${asData(data.value, data.max === undefined ? {} : { max: data.max })}`;
}

export const result = (said: Said, data?: Data): ToolResult => ({
  content: [{ type: "text", text: `${said}${shownData(data)}` }],
});

/**
 * Why a tool did not do what was asked: codes that do not change, for an assistant and for a script
 * (docs/mcp-remote.md has them, written by docs.test.ts).
 */
export const ERRORS = {
  INVALID_ARGUMENTS:
    "An argument is missing, unknown or not of the right form: nothing was called.",
  WOULD_BE_REFUSED: "A dry run found why the call would be refused.",
  UNKNOWN_TOOL: "The server has no tool of this name.",
  NOT_FOUND: "There is no such item in what the token may read.",
  FORBIDDEN:
    "The role or the environments of the token do not allow it, or an assistant may not do it (production).",
  PERSON_ONLY: "ADR 8 leaves it to a person, whatever the token.",
  TOKEN_REFUSED: "The token was revoked or has expired.",
  CONFLICT: "What is already there stops it.",
  REJECTED: "The api refuses what was asked: a value it does not take, or a state that forbids it.",
  DRAFT_REFUSED:
    "A draft does not say how sure its fields are, or where they come from, or a field of low confidence would no longer be low.",
  MAPPING_STOPPED: "The mapping stopped on this input; the data has the code, the field and why.",
  OUT_OF_RANGE: "`start` is past the end.",
  TOO_LARGE: "The file is too large to be read or sent through this server.",
  RATE_LIMITED: "Too many calls in a minute: nothing was done.",
  TIMEOUT: "The api did not answer in time. A change may have been made all the same.",
  UNAVAILABLE: "The api cannot do it now. A change may have been made all the same.",
  SERVER_FAULT: "The MCP server itself failed; its log says why.",
} as const;
export type ErrorCode = keyof typeof ERRORS;

/** A tool that did not do what was asked: why, and what to do next. */
export const refusal = (code: ErrorCode, why: Said, next: Said, data?: Data): ToolResult => ({
  content: [{ type: "text", text: `Error ${code}: ${why} Next: ${next}${shownData(data)}` }],
  isError: true,
});

/** An item that is not there, and the tool that lists those that are. */
export const notThere = (what: Said, list: ToolName): ToolResult =>
  refusal("NOT_FOUND", say`There is no ${what}.`, say`${list} gives the ids.`);

/**
 * How long a call of the API may take, in milliseconds: longer than the API itself gives its routes
 * (services/api/src/limits.ts: 30 s, and 120 s for those that run fixtures), so that what reaches the
 * assistant is the API's answer, which says what was too long, and not a guess of this server.
 * tool.test.ts compares them.
 */
export const API_TIMEOUT_MS = 35_000;
export const SLOW_API_TIMEOUT_MS = 125_000;

/** What an API call that failed means, and what to do next. */
function failureOf(error: ApiError, acted: boolean): readonly [ErrorCode, Said, Said] {
  const { status } = error;
  // No answer, or one of the server's own failures: nobody knows here whether the API did it.
  const again = acted
    ? say`It may have been done all the same: read what is there before you call again.`
    : say`Try again in a moment.`;
  if (status === 0) {
    return (error.cause as { name?: unknown } | undefined)?.name === "TimeoutError"
      ? ["TIMEOUT", say`The API did not answer in time.`, again]
      : ["UNAVAILABLE", say`The API cannot be reached.`, again];
  }
  if (status >= 500) return ["UNAVAILABLE", say`The API answered ${status}: not now.`, again];
  switch (status) {
    case 401:
      return [
        "TOKEN_REFUSED",
        say`The token of this connection was revoked or has expired.`,
        say`Tell the user, who connects this server with another.`,
      ];
    case 403:
      return [
        "FORBIDDEN",
        say`The API refused it: the token of this connection may not do this there, or an assistant may not.`,
        say`get_connection says what the token may do; for the rest, tell the user.`,
      ];
    case 404:
      return [
        "NOT_FOUND",
        say`There is no such item.`,
        say`List the items, and use an id of the list.`,
      ];
    case 409:
      return [
        "CONFLICT",
        say`What is already there stops it.`,
        say`Read what is there, then change the call.`,
      ];
    case 429:
      return [
        "RATE_LIMITED",
        say`Too many calls: nothing was done.`,
        say`Wait a minute, then call again.`,
      ];
    default:
      return [
        "REJECTED",
        say`The API answered ${status}: it does not take what was asked.`,
        say`Correct the call as the data says, then call again.`,
      ];
  }
}

/** Told of a failure that is none of the API's: a fault of this server, which its log must say. */
export type OnFault = (error: unknown) => void;

/** A call the API refused, in words the assistant can act on. */
export function apiFailure(
  error: unknown,
  {
    before = NOTHING,
    acted = false,
    onFault,
  }: { before?: Said; acted?: boolean; onFault?: OnFault } = {},
): ToolResult {
  if (error instanceof ApiError) {
    const [code, why, next] = failureOf(error, acted);
    const said = [
      error.problem?.detail,
      ...(error.problem?.errors ?? []).map(
        (issue) => `${issue.location}${issue.path ?? ""}: ${issue.message}`,
      ),
    ].filter((line) => line !== undefined);
    return refusal(
      code,
      say`${before}${why}`,
      next,
      said.length === 0 ? undefined : { text: said.join("\n") },
    );
  }
  onFault?.(error);
  return refusal(
    "SERVER_FAULT",
    say`${before}This server failed, and its log says why.`,
    acted
      ? say`It may have been done all the same: read what is there, and tell the user.`
      : say`Tell the user: calling again will most likely fail again.`,
  );
}

/**
 * Reads an item that may not be there: undefined when the API says there is none (404). Any other
 * failure is not an answer to that question, and goes on.
 */
export const ifThere = <T>(reading: Promise<T>): Promise<T | undefined> =>
  reading.catch((error: unknown) => {
    if (error instanceof ApiError && error.status === 404) return undefined;
    throw error;
  });

/** Whether the API refused a call because of what is already there. */
export const isConflict = (error: unknown) => error instanceof ApiError && error.status === 409;

/** Gives the API client of one tool, which marks its calls with the tool's name. */
export type ApiFor = (tool: string) => LibrediApi;

type Shape = z.core.$ZodLooseShape;
type InputOf<S extends Shape> = z.output<z.ZodObject<S, z.core.$strict>>;

interface Described<S extends Shape> {
  readonly name: ToolName;
  readonly title: string;
  readonly description: string;
  /** The arguments; any other is refused, by name. */
  readonly input: S;
}

/** A tool that reads, or tries something and keeps nothing. */
export interface ReadTool<S extends Shape> extends Described<S> {
  readonly run: (input: InputOf<S>, api: LibrediApi) => Promise<ToolResult>;
}

/** What an action would do, for a dry run. */
export interface Plan {
  /** What it would do: "create the partner in test". */
  readonly would: Said;
  /** What it would do it with: names and values, given as data. */
  readonly details?: unknown;
  /** Why it would be refused; none when it would be done. */
  readonly problems?: readonly Said[];
}

/**
 * A tool that does something in a test environment: changes or sends something, or tries a file or
 * a mapping and keeps nothing (`tries`).
 */
export interface ActionTool<S extends Shape> extends Described<S> {
  /** The role the API asks for (permissions.test.ts checks it is the contract's). */
  readonly role: "operator" | "admin";
  /** Whether it only tries something: nothing is kept, changed or sent. */
  readonly tries?: boolean;
  /** Whether it replaces or deletes what is there, which nothing of the server puts back. */
  readonly destructive?: boolean;
  /** Whether it reaches something outside the instance, such as a partner's server. */
  readonly outside?: boolean;
  /** Whether the same call made twice does no more than one. */
  readonly idempotent: boolean;
  readonly plan: (input: InputOf<S>, api: LibrediApi) => Promise<Plan>;
  readonly run: (input: InputOf<S>, api: LibrediApi) => Promise<ToolResult>;
}

const ROLES = ["viewer", "operator", "admin"] as const;

/**
 * Why the API would refuse an action of this role in this environment: the role and the
 * environments of the token, and production, which an assistant never changes (ADR 8). Without an
 * environment (a mapping belongs to none), the role only.
 */
async function accessProblems(
  api: LibrediApi,
  role: "operator" | "admin",
  environment: string | undefined,
): Promise<Said[]> {
  const token = await api.getCurrentToken();
  const problems: Said[] = [];
  if (ROLES.indexOf(token.role) < ROLES.indexOf(role)) {
    problems.push(
      say`the API token of this connection has the ${token.role} role, and this needs ${role}`,
    );
  }
  if (environment === undefined) return problems;
  const target = (await api.listEnvironments()).items.find((known) => known.key === environment);
  if (target === undefined) problems.push(say`there is no environment ${environment}`);
  else if (target.isProduction) {
    problems.push(say`an assistant changes nothing in production: a person does it`);
  } else if (!(token.environments as readonly string[]).includes(environment)) {
    problems.push(say`the API token of this connection does not act on ${environment}`);
  }
  return problems;
}

export const dryRun = z
  .boolean()
  .default(false)
  .describe("Say what would be done, and what would be refused, without doing it.");

type Handler = (
  request: { readonly params: { readonly name: string } },
  context: unknown,
) => unknown;

/** What a person does, by the words its name would have. */
const PERSONS = /promote|promotion|deploy|token|secret|password|credential/i;

const unknownTool = (name: string): ToolResult =>
  PERSONS.test(name)
    ? refusal(
        "PERSON_ONLY",
        say`There is no such tool: promotions to production, API tokens and secrets are a person's, in the console.`,
        say`Tell the user what there is to do there; check_promotion says whether a flow is ready.`,
        { text: name },
      )
    : refusal(
        "UNKNOWN_TOOL",
        say`There is no such tool.`,
        say`Call one of those the server lists.`,
        { text: name },
      );

/** A tool as it is registered, its schema built: the same for every request. */
interface Built {
  readonly name: ToolName;
  readonly config: {
    readonly title: string;
    readonly description: string;
    readonly inputSchema: z.ZodObject;
    readonly annotations: Record<string, boolean>;
  };
  readonly run: (input: unknown, api: LibrediApi, onFault?: OnFault) => Promise<ToolResult>;
}

/**
 * The tools of the server. They are described once, when the service starts; the server is
 * stateless, so each request registers them on an MCP server of its own, for the token it carries.
 */
export class Toolbox {
  readonly #tools: Built[] = [];

  /**
   * Registers the tools on the MCP server of one request. The API client of a tool has only the
   * operations the tool declares (permissions.ts): a tool that declares none is refused here, an
   * operation it does not declare when it asks for it. It is made when the tool is called.
   */
  serve(server: McpServer, apiFor: ApiFor, onFault?: OnFault): void {
    this.#answerUnknown(server);
    // The tools are those of the service for as long as it runs: no client waits for news of them.
    server.server.registerCapabilities({ tools: { listChanged: false } });
    for (const { name, config, run } of this.#tools) {
      operationsOf(name);
      server.registerTool(name, config, (input: unknown) =>
        run(input, restrictedTo(apiFor(name), name), onFault),
      );
    }
  }

  /**
   * Answers a call of a tool there is not as any refusal: the SDK would answer an error of its own,
   * with the name as it came and nothing to do next. What is left to a person (ADR 8) is said so.
   */
  #answerUnknown(server: McpServer): void {
    const inner = server.server;
    const set = inner.setRequestHandler.bind(inner) as (method: string, handler: Handler) => void;
    const known = new Set<string>(this.#tools.map((tool) => tool.name));
    const wrapped = (method: string, handler: Handler) =>
      set(
        method,
        method !== "tools/call"
          ? handler
          : async (request, context) =>
              known.has(request.params.name)
                ? handler(request, context)
                : unknownTool(request.params.name),
      );
    Object.assign(inner, { setRequestHandler: wrapped });
  }

  /** What the API refuses comes back in words. */
  #add<S extends Shape>(
    tool: Described<S>,
    annotations: Record<string, boolean>,
    run: (input: InputOf<S>, api: LibrediApi) => Promise<ToolResult>,
    acts = false,
  ): void {
    const schema = z.strictObject(tool.input) as z.ZodObject;
    this.#tools.push({
      name: tool.name,
      config: {
        title: tool.title,
        description: tool.description,
        inputSchema: advertised(schema),
        annotations,
      },
      run: async (input, api, onFault) => {
        // Checked here rather than by the SDK, whose message lists the rules and not what to do.
        const wrong = argumentProblems(schema, input ?? {});
        if (wrong.problems !== undefined) {
          return refusal(
            "INVALID_ARGUMENTS",
            say`${tool.name} was not called: its arguments are not right.`,
            say`Correct them as the data says, then call again.`,
            { text: [...wrong.problems, needsOf(schema)].join("\n") },
          );
        }
        const dry = wrong.input["dry_run"] === true;
        try {
          return await run(wrong.input as InputOf<S>, api);
        } catch (error) {
          return apiFailure(error, {
            before: dry ? say`Dry run, nothing was done, and it could not be checked. ` : NOTHING,
            acted: acts && !dry,
            ...(onFault === undefined ? {} : { onFault }),
          });
        }
      },
    });
  }

  read<S extends Shape>(tool: ReadTool<S>): void {
    this.#add(tool, { readOnlyHint: true, idempotentHint: true }, tool.run);
  }

  action<S extends Shape>(tool: ActionTool<S>): void {
    const input = { ...tool.input, dry_run: dryRun };
    this.#add(
      { ...tool, input },
      {
        readOnlyHint: tool.tries === true,
        destructiveHint: tool.destructive === true,
        idempotentHint: tool.idempotent,
        openWorldHint: tool.outside === true,
      },
      async (given, api) => {
        const { dry_run, ...rest } = given as { dry_run: boolean } & Record<string, unknown>;
        const asked = rest as InputOf<S>;
        if (!dry_run) return tool.run(asked, api);
        const environment = (rest as { environment?: string }).environment;
        const access = await accessProblems(api, tool.role, environment);
        const refused = (problems: readonly Said[], data?: Data) =>
          refusal(
            "WOULD_BE_REFUSED",
            say`Dry run, nothing was done. ${tool.name} would be refused: ${join(problems, "; ")}.`,
            say`Correct that first; what a person must do, tell the user.`,
            data,
          );
        if (access.length > 0) return refused(access);
        const plan = await tool.plan(asked, api);
        const data = plan.details === undefined ? undefined : { value: plan.details, max: SHOWN };
        return (plan.problems ?? []).length > 0
          ? refused(plan.problems ?? [], data)
          : result(say`Dry run, nothing was done. ${tool.name} would ${plan.would}.`, data);
      },
      tool.tries !== true,
    );
  }
}

/**
 * The schema of a tool as the MCP server lists it. Its check is left to the tool: what the SDK says
 * of an argument that is not right is the error of a library, without what to do next. The JSON of
 * the schema is the same for every request.
 */
function advertised(schema: z.ZodObject): z.ZodObject {
  const json = z.toJSONSchema(schema, { io: "input", target: "draft-2020-12" });
  return {
    "~standard": {
      version: 1,
      vendor: "libredi",
      validate: (value: unknown) => ({ value }),
      jsonSchema: { input: () => json, output: () => json },
    },
  } as unknown as z.ZodObject;
}

// Arguments that several tools have.

export const environment = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,31}$/)
  .describe("Key of the environment: `test` or `production`, or another get_connection gives.")
  .meta({ examples: ["test"] });

export const testEnvironment = environment
  .default("test")
  .describe("A test environment, `test` by default. Production is refused.");

/** The id of an item, as a list gives it. */
export const itemId = (what: string, example = "12") =>
  z
    .string()
    .min(1)
    .max(64)
    .describe(what)
    .meta({ examples: [example] });

/** The id of a message, in the examples. */
export const MESSAGE_EXAMPLE = "0199e4f0-0000-7000-8000-000000000001";

/** A text searched in the names of a list. */
export const searched = (what: string, example: string) =>
  z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe(what)
    .meta({ examples: [example] });

export const cursorInput = z
  .string()
  .min(1)
  .max(64)
  .optional()
  .describe("Where the next page starts, as the answer before says.")
  .meta({ examples: [MESSAGE_EXAMPLE] });

export const idempotencyKey = z
  .string()
  .regex(/^[A-Za-z0-9._:-]{1,255}$/)
  .optional()
  .describe(
    "Chosen by you: calling again with the same key and the same arguments, within 24 hours, gives the first result without doing the work again. Another call needs another key.",
  )
  .meta({ examples: ["sample-order-1"] });

export const keyed = (key: string | undefined) =>
  key === undefined ? {} : { headers: { "Idempotency-Key": key } };

// A file given as an argument.

export type Encoding = "text" | "base64";

/** The bytes of a file given as text (UTF-8) or as base64. */
export const bytesOf = (content: string, encoding: Encoding): Uint8Array<ArrayBuffer> =>
  new Uint8Array(Buffer.from(content, encoding === "base64" ? "base64" : "utf8"));

/** Why a file given cannot be read: what is not base64 would be read as other bytes, silently. */
export const contentProblems = (content: string, encoding: Encoding): Said[] =>
  encoding === "base64" && (content.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(content))
    ? [say`the content is not base64`]
    : [];

// A long list, a page at a time.

export const pageInput = {
  start: z.int().min(0).max(1_000_000).default(0).describe("The first item to give, from 0."),
  limit: z.int().min(1).max(100).default(50).describe("Items to give, 50 by default, 100 at most."),
};

/** Characters of a list given at once, whatever its items hold: then the page ends before `limit`. */
const PAGE_TEXT = 60_000;

/** The first items of a list that fit in an answer: one at least. */
export function fitting<T>(items: readonly T[]): readonly T[] {
  let size = 0;
  const end = items.findIndex((item, at) => {
    size += jsonText(item, { most: ITEM_TEXT }).length;
    return at > 0 && size > PAGE_TEXT;
  });
  return end === -1 ? items : items.slice(0, end);
}

/**
 * A page of a list that the API gives whole, and the sentence that says what it is a page of.
 * `shape` makes an item as it is given, before the page is measured: what it leaves out (the
 * settings of a flow, the document of a version) takes no place.
 */
export function pageOf<T, Shown = T>(
  items: readonly T[],
  page: { readonly start: number; readonly limit: number },
  what: Said,
  shape: (item: T) => Shown = (item) => item as unknown as Shown,
): { items: readonly Shown[]; said: Said } {
  const given = fitting(items.slice(page.start, page.start + page.limit).map(shape));
  const end = page.start + given.length;
  const more =
    end < items.length
      ? say` More follow: call again with start ${end} (${items.length - end} left).`
      : NOTHING;
  const range =
    given.length === items.length
      ? NOTHING
      : given.length === 0
        ? say`, none from ${page.start}`
        : say`, ${page.start + 1} to ${end} given`;
  return { items: given, said: say`${items.length} ${what}${range}.${more}` };
}

/**
 * A page of a list the API gives by cursor. When its items do not all fit, the next page starts
 * after the last one given: the cursor of these lists is the id of an item.
 */
export function cursorPage<T extends { readonly id: string }>(
  page: { readonly items: readonly T[]; readonly nextCursor: string | null },
  what: Said,
): ToolResult {
  const items = fitting(page.items);
  const next = items.length < page.items.length ? (items.at(-1)?.id ?? null) : page.nextCursor;
  const more = next === null ? NOTHING : say` More follow: call again with cursor ${next}.`;
  return result(say`${items.length} ${what}.${more}`, { items });
}

/** Whether a text is found in one of the values, ignoring case; always when no text is asked. */
export function mentions(text: string | undefined, ...values: (string | null)[]): boolean {
  if (text === undefined) return true;
  const wanted = text.toLowerCase();
  return values.some((value) => value?.toLowerCase().includes(wanted) === true);
}

// A long text, a part at a time.

/** Characters of a text given at once. */
export const TEXT_PART = 50_000;

export const startInput = z
  .int()
  .min(0)
  .default(0)
  .describe("The first character to give, 0 by default.");

/** A part of a text, which never starts or ends between the two halves of a character. */
export function partOf(
  text: string,
  from: number,
  size = TEXT_PART,
): { text: string; start: number; end: number; rest: Said } | undefined {
  if (from >= text.length) return undefined;
  const first = text.charCodeAt(from);
  const start = from > 0 && first >= 0xdc00 && first <= 0xdfff ? from - 1 : from;
  let end = Math.min(text.length, start + size);
  const last = text.charCodeAt(end - 1);
  if (end < text.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
  // What nobody sees is shown longer than it is: the part ends where the answer does, so that the
  // next one starts at what was not given.
  end = start + fits(text.slice(start, end));
  const rest =
    end < text.length
      ? say` More follows: call again with start ${end} (${text.length - end} characters left).`
      : NOTHING;
  return { text: text.slice(start, end), start, end, rest };
}

/** An answer that gives a long text in parts, from `start`. */
export function inParts(what: Said, text: string, start: number, size = TEXT_PART): ToolResult {
  const part = partOf(text, start, size);
  if (part === undefined) {
    return refusal(
      "OUT_OF_RANGE",
      say`There are ${text.length} characters: start must be below that.`,
      say`Call again with a lower start, or stop: the whole text was given.`,
    );
  }
  const range =
    part.start === 0 && part.end === text.length
      ? NOTHING
      : say`, characters ${part.start} to ${part.end} of ${text.length}`;
  return result(say`${what}${range}.${part.rest}`, { text: part.text });
}

/** The same JSON value, whatever the order of the keys of its objects. */
export function sameValue(a: unknown, b: unknown): boolean {
  const canonical = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(canonical)
      : value !== null && typeof value === "object"
        ? Object.fromEntries(
            Object.entries(value)
              .filter(([, inner]) => inner !== undefined)
              .sort(([x], [y]) => (x < y ? -1 : 1))
              .map(([key, inner]) => [key, canonical(inner)]),
          )
        : value;
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

/** What an update would change: the fields it names whose value differs, from and to. */
export function changesOf(
  current: object,
  patch: object,
): Record<string, { from: unknown; to: unknown }> {
  const now = current as Readonly<Record<string, unknown>>;
  return Object.fromEntries(
    Object.entries(patch)
      .filter(([name, to]) => to !== undefined && !sameValue(now[name], to))
      .map(([name, to]) => [name, { from: now[name], to }]),
  );
}

/** An object without its undefined values: those of `T` that may be undefined are optional. */
type Given<T> = { [K in keyof T as undefined extends T[K] ? never : K]: T[K] } & {
  [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>;
};

/** The names of what an update changes, in a sentence. */
export const namesOf = (changes: object): Said => {
  const names = Object.keys(changes);
  return names.length === 0 ? say`nothing` : listed(names);
};

/** The fields of an input that were given: the API keeps what a change does not name. */
export const given = <T extends object>(input: T): Given<T> =>
  Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)) as Given<T>;
