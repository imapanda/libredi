import { z } from "zod";

/*
 * The arguments of a call, checked against the schema the assistant was given, and what is wrong
 * with them in words it can act on: one line per argument, with what it takes.
 */

/** Deeper values are refused before anything reads them: no file or mapping needs them. */
export const MOST_DEPTH = 64;

/** Whether a JSON value nests deeper than that, without recursion: a caller chose its depth. */
function tooDeep(value: unknown): boolean {
  let level: unknown[] = [value];
  for (let depth = 0; level.length > 0; depth++) {
    if (depth > MOST_DEPTH) return true;
    level = level.flatMap((item) =>
      item !== null && typeof item === "object" ? Object.values(item) : [],
    );
  }
  return false;
}

/** The argument closest to one that does not exist, by its letters; none when none is close. */
function closest(name: string, names: readonly string[]): string | undefined {
  const plain = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, "");
  const wanted = plain(name);
  // Two letters are the start of anything.
  if (wanted.length < 3) return undefined;
  return names.find((known) => {
    const text = plain(known);
    return text === wanted || text.startsWith(wanted) || wanted.startsWith(text);
  });
}

/** Characters of a name that no argument has, said back. */
const MOST_NAME = 100;

type Issue = z.core.$ZodIssue;

/** One line for what is wrong with an argument. */
function line(issue: Issue, names: readonly string[]): string {
  const at = issue.path.map(String).join(".");
  if (issue.code === "unrecognized_keys") {
    return issue.keys
      .map((key) => {
        const near = issue.path.length === 0 ? closest(key, names) : undefined;
        const said = key.length > MOST_NAME ? `${key.slice(0, MOST_NAME)}...` : key;
        const meant = near === undefined ? "" : `: did you mean ${near}?`;
        return `${at === "" ? "" : `${at}: `}no argument is named ${said}${meant}`;
      })
      .join("\n");
  }
  if (issue.code === "invalid_type" && issue.input === undefined) return `${at}: it is needed`;
  if (issue.code === "invalid_value") {
    return `${at}: one of ${issue.values.map((value) => JSON.stringify(value)).join(", ")}`;
  }
  if (issue.code === "invalid_format" && issue.format === "regex") {
    return `${at}: not of the form ${issue.pattern ?? "asked"}`;
  }
  // The shapes an argument may have: what is wrong with the closest one.
  if (issue.code === "invalid_union") {
    const nearest = [...issue.errors].sort((a, b) => a.length - b.length)[0] ?? [];
    if (nearest.length > 0) {
      return nearest
        .map((inner) => line({ ...inner, path: [...issue.path, ...inner.path] } as Issue, names))
        .join("\n");
    }
  }
  return `${at === "" ? "" : `${at}: `}${issue.message}`;
}

/** Problems said of one call: enough to correct it. */
const MOST = 20;

/** The arguments as the tool takes them, its defaults filled in, or what is wrong with them. */
export function argumentProblems(
  schema: z.ZodObject,
  given: unknown,
):
  | { readonly input: Record<string, unknown>; readonly problems?: undefined }
  | { readonly problems: readonly string[] } {
  if (tooDeep(given)) return { problems: [`An argument nests deeper than ${MOST_DEPTH} levels.`] };
  // The input of an issue tells an argument left out from one of the wrong kind.
  const checked = schema.safeParse(given, { reportInput: true });
  if (checked.success) return { input: checked.data };
  const names = Object.keys(schema.shape);
  const lines = checked.error.issues.flatMap((issue) => line(issue, names).split("\n"));
  return {
    problems:
      lines.length > MOST
        ? [...lines.slice(0, MOST), `... and ${lines.length - MOST} more`]
        : lines,
  };
}

/** The arguments a tool takes, those it needs first. */
export function needsOf(schema: z.ZodObject): string {
  const needed = Object.entries(schema.shape).map(
    ([name, type]) => [name, !(type as z.ZodType).safeParse(undefined).success] as const,
  );
  const named = (wanted: boolean) => needed.filter(([, is]) => is === wanted).map(([name]) => name);
  const [all, optional] = [named(true), named(false)];
  return [
    all.length === 0 ? "It needs no argument" : `It needs ${all.join(", ")}`,
    optional.length === 0 ? "." : `; it also takes ${optional.join(", ")}.`,
  ].join("");
}

/**
 * The schema of a tool as the MCP server lists it. Its check is left to the tool: what the SDK says
 * of an argument that is not right is the error of a library, without what to do next. The JSON of
 * the schema is the same for every request.
 */
export function advertised(schema: z.ZodObject): z.ZodObject {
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

type Handler = (
  request: { readonly params: { readonly name: string } },
  context: unknown,
) => unknown;

/** What is used of a server of the MCP SDK, before its first tool is registered. */
interface Server {
  readonly server: { setRequestHandler: (...args: never[]) => void };
}

/**
 * Answers a call of a tool there is not as any refusal: the SDK would answer an error of its own, with
 * the name as it came and nothing to do next. To be called before the first tool is registered.
 */
export function answerUnknownTools(
  { server }: Server,
  known: (name: string) => boolean,
  answer: (name: string) => unknown,
): void {
  const set = server.setRequestHandler.bind(server) as unknown as (
    method: string,
    handler: Handler,
  ) => void;
  const wrapped = (method: string, handler: Handler) =>
    set(
      method,
      method !== "tools/call"
        ? handler
        : async (request, context) =>
            known(request.params.name) ? handler(request, context) : answer(request.params.name),
    );
  Object.assign(server, { setRequestHandler: wrapped });
}
