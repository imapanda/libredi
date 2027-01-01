import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  namesOfConnectors,
  namesOfUrl,
  redactEnv,
  redactJson,
  redactYaml,
  secretsOfUrl,
  urlsOf,
} from "./config.ts";
import {
  Known,
  NAME_KINDS,
  type Name,
  type NameKind,
  secretsOf,
  secretsOfSetting,
} from "./known.ts";
import { redactLogLine } from "./logs.ts";
import { scan } from "./scan.ts";
import { scrubText } from "./text.ts";

/*
 * The program scripts/support-bundle.sh runs, in the image of the api and without a network, on each
 * thing that goes in a bundle: what comes on its input, redacted, goes out on its output.
 *
 *   node main.ts log <service>   the lines of a container
 *   node main.ts env|json|yaml   .env, a file of the configuration folder, compose.override.yaml
 *   node main.ts text            anything else: the diagnosis, the versions, the figures
 *   node main.ts names           what each pseudonym stands for, for whoever runs the installation
 *   node main.ts scan <folder>   the last look at the files of the bundle: exit 1 when one holds
 *                                something, with its place and never what it is
 *
 * What the installation knows is in the folder SUPPORT_KNOWN: `settings` (a value of a secret setting
 * on each line), `names` (`<kind>|<value>` on each line; the kind `url` is an address), `config/` and `files/` (the configuration
 * folder and the files of tokens, mounted read-only). SUPPORT_SALT is random, and made for each bundle.
 */

/** A longer line is a document or a dump, whatever it says: it is not read whole. */
const LONGEST_LINE = 64 * 1024;
/** Files of secrets are small; anything larger in that folder is something else. */
const LARGEST_SECRET = 64 * 1024;

function read(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

/** Every file under a folder, as paths; none when it does not exist. */
function files(folder: string): string[] {
  try {
    return readdirSync(folder, { recursive: true, withFileTypes: true })
      .map((entry) => join(entry.parentPath, entry.name))
      .filter((path) => statSync(path, { throwIfNoEntry: false })?.isFile() === true);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** What the installation knows, from the folder the script prepared. */
export function load(folder: string, salt: string): Known {
  if (salt.length < 16) throw new Error("SUPPORT_SALT must be random, and at least 16 characters");
  const secrets = read(join(folder, "settings")).split("\n").flatMap(secretsOfSetting);
  for (const path of [...files(join(folder, "config/secrets")), ...files(join(folder, "files"))]) {
    if (statSync(path).size <= LARGEST_SECRET)
      secrets.push(...secretsOf(readFileSync(path, "utf8")));
  }
  // The passwords and addresses of Alertmanager are in its own file (docs/monitoring.md).
  for (const path of files(join(folder, "config/alertmanager"))) {
    for (const [, value = ""] of read(path).matchAll(
      /^[\s-]*\w*(?:password|secret|token|key|credentials|url)\w*:\s*["']?([^"'#\s][^"'#]*)/gim,
    )) {
      secrets.push(...secretsOf(value), ...secretsOfUrl(value.trim()));
    }
  }
  const names: Name[] = [];
  const urls = [
    ...urlsOf(read(join(folder, "config/connectors/connectors.json"))),
    ...urlsOf(read(join(folder, "config/alerts/alerts.json"))),
  ];
  for (const line of read(join(folder, "names")).split("\n")) {
    const at = line.indexOf("|");
    const [kind, value] = [line.slice(0, at), line.slice(at + 1)];
    if (kind === "url") urls.push(value);
    else if (NAME_KINDS.some((k) => k === kind)) names.push({ kind: kind as NameKind, value });
  }
  for (const url of urls) {
    names.push(...namesOfUrl(url));
    secrets.push(...secretsOfUrl(url));
  }
  names.push(...namesOfConnectors(read(join(folder, "config/connectors/connectors.json"))));
  return new Known(secrets, names, salt);
}

async function whole(input: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of input) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

interface Io {
  readonly input: NodeJS.ReadableStream;
  readonly write: (text: string) => void;
  readonly env: Readonly<Record<string, string | undefined>>;
}

/** Runs the program and returns its exit status: 0, 1 when a scan found something, 2 on a wrong use. */
export async function run(argv: readonly string[], io: Io): Promise<number> {
  const [mode, argument] = argv;
  const known = load(io.env["SUPPORT_KNOWN"] ?? "/known", io.env["SUPPORT_SALT"] ?? "");
  switch (mode) {
    case "log": {
      // Line by line: a day of logs does not fit in memory, and a service may have logged one.
      let run = { line: "", count: 0 };
      const flush = () => {
        if (run.count > 1) io.write(`[the line above, ${run.count} times in all]\n`);
      };
      for await (const line of createInterface({
        input: io.input,
        crlfDelay: Number.POSITIVE_INFINITY,
      })) {
        const shown =
          line.length > LONGEST_LINE
            ? `[a line of ${line.length} characters, removed]`
            : redactLogLine(known, argument ?? "", line);
        if (shown === run.line) {
          run.count += 1;
          continue;
        }
        flush();
        run = { line: shown, count: 1 };
        io.write(`${shown}\n`);
      }
      flush();
      return 0;
    }
    case "env":
      io.write(redactEnv(known, await whole(io.input)));
      return 0;
    case "json":
      io.write(redactJson(known, await whole(io.input)));
      return 0;
    case "yaml":
      io.write(redactYaml(known, await whole(io.input)));
      return 0;
    case "text":
      io.write(scrubText(known, await whole(io.input)));
      return 0;
    case "names":
      for (const { pseudonym, value } of known.pseudonyms) io.write(`${pseudonym}\t${value}\n`);
      return 0;
    case "scan": {
      if (argument === undefined) break;
      const found = files(argument).sort();
      if (found.length === 0) throw new Error(`there is no file to check in ${argument}`);
      let clean = true;
      for (const path of found) {
        const name = path.slice(argument.length + 1);
        for (const { line, what } of scan(known, readFileSync(path, "utf8"))) {
          clean = false;
          io.write(`${name}:${line}: ${what}\n`);
        }
      }
      return clean ? 0 : 1;
    }
  }
  io.write("usage: main.ts log <service> | env | json | yaml | text | names | scan <folder>\n");
  return 2;
}

if (import.meta.main) {
  process.exitCode = await run(process.argv.slice(2), {
    input: process.stdin,
    write: (text) => process.stdout.write(text),
    env: process.env,
  });
}
