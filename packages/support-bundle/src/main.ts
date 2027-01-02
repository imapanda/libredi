import { closeSync, createReadStream, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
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
import { linesOf } from "./lines.ts";
import { redactLogLine } from "./logs.ts";
import { scanLine } from "./scan.ts";
import { createScrubber, LONGEST_LINE } from "./text.ts";

/*
 * The program scripts/support-bundle.sh runs, in the image of the api and without a network, on each
 * thing that goes in a bundle: what comes on its input, redacted, goes out on its output.
 *
 *   node main.ts log <service>   the lines of a container
 *   node main.ts env|json|yaml   .env, a file of the configuration folder, compose.override.yaml
 *   node main.ts text            anything else: the diagnosis, the versions, the figures
 *   node main.ts names           what each pseudonym stands for, for whoever runs the installation
 *   node main.ts scan <folder>   the last look at the files of the bundle: exit 3 when one holds
 *                                something, with its place and never what it is
 *
 * It exits 0 when it is done, 3 as above, 2 on a wrong use, and 1 when it breaks.
 *
 * What the installation knows is in the folder SUPPORT_KNOWN: `settings` (a value of a secret setting
 * on each line), `names` (`<kind>|<value>` on each line; the kind `url` is an address), `config/` and
 * `files/` (the configuration folder and the files of tokens, mounted read-only). SUPPORT_SALT is
 * random, and made for each bundle.
 */

/** Files of secrets, lists of names and configurations are small: more is something else. */
const LARGEST = { secret: 64 * 1024, names: 32 * 1024 * 1024, config: 4 * 1024 * 1024 } as const;
/** The exit status of a scan that found something. */
const FOUND = 3;

/** A file as text, cut after `most` bytes; empty when there is none. */
function read(path: string, most: number): string {
  let file: number;
  try {
    file = openSync(path, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
  try {
    if (!fstatSync(file).isFile()) return "";
    const bytes = Buffer.alloc(Math.min(most, fstatSync(file).size));
    let length = 0;
    for (let n = 1; n > 0 && length < bytes.length; length += n) {
      n = readSync(file, bytes, length, bytes.length - length, null);
    }
    return bytes.toString("utf8", 0, length);
  } finally {
    closeSync(file);
  }
}

/** Every path under a folder, in order; none when it does not exist. */
function paths(folder: string): string[] {
  try {
    return readdirSync(folder, { recursive: true, withFileTypes: true })
      .filter((entry) => !entry.isDirectory())
      .map((entry) => join(entry.parentPath, entry.name))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** What the installation knows, from the folder the script prepared. */
export function load(folder: string, salt: string): Known {
  if (salt.length < 16) throw new Error("SUPPORT_SALT must be random, and at least 16 characters");
  const secrets = read(join(folder, "settings"), LARGEST.names)
    .split("\n")
    .flatMap(secretsOfSetting);
  const alertmanager = paths(join(folder, "config/alertmanager"));
  const isYaml = (path: string) => /\.ya?ml$/.test(path);
  // A password of Alertmanager is in a file of its own (docs/monitoring.md), or in its YAML.
  for (const path of [
    ...paths(join(folder, "config/secrets")),
    ...paths(join(folder, "files")),
    ...alertmanager.filter((path) => !isYaml(path)),
  ]) {
    const held = read(path, LARGEST.secret);
    secrets.push(...secretsOf(held), ...secretsOfUrl(held.trim()));
  }
  for (const line of alertmanager
    .filter(isYaml)
    .flatMap((p) => read(p, LARGEST.config).split("\n"))) {
    const [, value = ""] =
      /(?:password|secret|token|key|credentials|url)[a-z_]{0,20}:\s{1,20}["']?([^"'#\s][^"'#]{0,2000})/i.exec(
        line,
      ) ?? [];
    secrets.push(...secretsOf(value), ...secretsOfUrl(value.trim()));
  }
  const connectors = read(join(folder, "config/connectors/connectors.json"), LARGEST.config);
  const names: Name[] = namesOfConnectors(connectors);
  const urls = [
    ...urlsOf(connectors),
    ...urlsOf(read(join(folder, "config/alerts/alerts.json"), LARGEST.config)),
  ];
  for (const line of read(join(folder, "names"), LARGEST.names).split("\n")) {
    const at = line.indexOf("|");
    const [kind, value] = [line.slice(0, at), line.slice(at + 1)];
    if (kind === "url") urls.push(value);
    else if (NAME_KINDS.some((k) => k === kind)) names.push({ kind: kind as NameKind, value });
  }
  for (const url of urls) {
    names.push(...namesOfUrl(url));
    secrets.push(...secretsOfUrl(url));
  }
  return new Known(secrets, names, salt);
}

interface Io {
  readonly input: AsyncIterable<Buffer | string>;
  readonly write: (text: string) => void;
  readonly env: Readonly<Record<string, string | undefined>>;
}

/** The whole input, or what says that it is too large to be one of our files. */
async function whole(input: Io["input"], redact: (text: string) => string): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of input) {
    size += chunk.length;
    if (size > LARGEST.config) return `[more than ${LARGEST.config} bytes, not included]\n`;
    chunks.push(Buffer.from(chunk));
  }
  return redact(Buffer.concat(chunks).toString("utf8"));
}

/** Each line of the input, redacted; the same one several times in a row is written once. */
async function eachLine({ input, write }: Io, redact: (line: string) => string): Promise<void> {
  let last = { shown: "", count: 0 };
  const flush = () => {
    if (last.count > 1) write(`[the line above, ${last.count} times in all]\n`);
  };
  for await (const { text, length } of linesOf(input, LONGEST_LINE)) {
    const shown = length > text.length ? `[a line of ${length} characters, removed]` : redact(text);
    if (shown !== "" && shown === last.shown) {
      last.count += 1;
      continue;
    }
    flush();
    last = { shown, count: 1 };
    write(`${shown}\n`);
  }
  flush();
}

/** Writes the place of whatever the files of a folder still hold; returns whether there was none. */
async function check(known: Known, folder: string, write: Io["write"]): Promise<boolean> {
  const found = paths(folder);
  if (found.length === 0) throw new Error(`there is no file to check in ${folder}`);
  let clean = true;
  for (const path of found) {
    let number = 0;
    for await (const { text, length } of linesOf(createReadStream(path), 4 * LONGEST_LINE)) {
      number += 1;
      const left = length > text.length ? ["a line too long to be checked"] : scanLine(known, text);
      for (const what of left) {
        clean = false;
        write(`${path.slice(folder.length + 1)}:${number}: ${what}\n`);
      }
    }
  }
  return clean;
}

/** Runs the program and returns its exit status. */
export async function run(argv: readonly string[], io: Io): Promise<number> {
  const [mode, argument] = argv;
  const known = load(io.env["SUPPORT_KNOWN"] ?? "/known", io.env["SUPPORT_SALT"] ?? "");
  switch (mode) {
    case "log":
      await eachLine(io, (line) => redactLogLine(known, argument ?? "", line));
      return 0;
    case "text":
      await eachLine(io, createScrubber(known));
      return 0;
    case "env":
      io.write(await whole(io.input, (text) => redactEnv(known, text)));
      return 0;
    case "json":
      io.write(await whole(io.input, (text) => redactJson(known, text)));
      return 0;
    case "yaml":
      io.write(await whole(io.input, (text) => redactYaml(known, text)));
      return 0;
    case "names":
      for (const { pseudonym, value } of known.pseudonyms) io.write(`${pseudonym}\t${value}\n`);
      return 0;
    case "scan":
      if (argument === undefined) break;
      return (await check(known, argument, io.write)) ? 0 : FOUND;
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
