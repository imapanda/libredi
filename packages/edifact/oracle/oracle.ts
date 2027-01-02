/*
 * StAEDI as a test oracle (#53): an independent reader, in Java, of the same files.
 *
 *   node oracle/oracle.ts build <folder>        # writes the interchanges Libredi builds
 *   node oracle/oracle.ts generate <folder> <how many> <seed>
 *   node oracle/oracle.ts compare <results.jsonl> [known-differences.json]
 *
 * `build` writes, for every valid sample of the corpus but CONTRL, the interchange that
 * `buildInterchange` makes from what `readMessage` reads of it (as document.test.ts does), so that
 * the oracle checks what Libredi writes as well as what it reads. `compare` reads what StAEDI saw of
 * each file (tools/staedi-oracle/Oracle.java) and compares it with Libredi's engine:
 *
 * - the verdict of the layers StAEDI checks without message schemas (the tokenizer and the
 *   envelopes), as findings such as `count@UNT` or `character@NAD`;
 * - the segments and their elements, when both read the whole file.
 *
 * `generate` writes interchanges at random (generated.ts), for which the verdict alone is compared, and
 * the segments when both take the file: the two readers name a missing segment in other words.
 *
 * A difference must be listed, with its reason, in oracle/known-differences.json; one that is not,
 * or a listed one that no longer happens, fails. scripts/staedi-oracle.sh runs the whole thing.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildInterchange, type MessageToBuild } from "../src/build.ts";
import { type MessageDocument, readMessage } from "../src/document.ts";
import { parseInterchanges } from "../src/parser.ts";
import { type ElementData, interchangeData, serializeData } from "../src/serialize.ts";
import { readSample, samples } from "../src/testing/corpus.ts";
import { corpusRegistries } from "../src/testing/corpus-registry.ts";
import type { Message } from "../src/tree.ts";
import { validate } from "../src/validate.ts";
import { generated } from "./generated.ts";

/** What Oracle.java prints for a file. */
interface Seen {
  readonly file: string;
  readonly segments: readonly { readonly tag: string; readonly elements: readonly unknown[] }[];
  readonly errors: readonly { readonly code: string; readonly tag: string | null }[];
  readonly fatal: string | null;
}

export interface KnownDifference {
  /** The end of the path of the file, such as `valid/orders-d96a-s3-unoc-accents.edi`. */
  readonly file: string;
  /** `staedi-only: <finding>`, `libredi-only: <finding>` or `segments`. */
  readonly difference: string;
  /** Why, and whose behaviour it is. */
  readonly reason: string;
}

// --- build -------------------------------------------------------------------------------------

function messagesOf(bytes: Uint8Array): Message[] {
  return parseInterchanges(bytes).interchanges.flatMap((interchange) =>
    interchange.items.flatMap((item) =>
      item.kind === "message"
        ? [item]
        : item.kind === "group"
          ? item.items.filter((inner): inner is Message => inner.kind === "message")
          : [],
    ),
  );
}

/** The interchanges Libredi builds back from the valid samples, by name. */
export function builtInterchanges(): Map<string, Uint8Array> {
  const built = new Map<string, Uint8Array>();
  for (const name of samples("valid").filter((sample) => !sample.startsWith("contrl"))) {
    const original = messagesOf(readSample("valid", name));
    const documents = original.map((m) => readMessage(m, corpusRegistries));
    const first = documents[0] as MessageDocument;
    const header = first["interchange"] as Record<string, Record<string, string>>;
    const identity = first["message"] as Record<string, string>;
    const version = header["syntax"]?.["version"] === "4" ? 4 : 3;
    const { declared: _, ...separators } = (original[0] as Message).interchange.separators;
    const messages: MessageToBuild[] = documents.map((document, i) => ({
      reference: String(i + 1),
      type: identity["type"] as string,
      version: "D",
      release: identity["release"] as string,
      agency: "UN",
      document,
    }));
    const data = buildInterchange(
      {
        syntax: { identifier: header["syntax"]?.["identifier"] as string, version },
        sender: { id: "9520000000035", qualifier: "14" },
        recipient: { id: "9520000000011", qualifier: "14" },
        reference: "IC000900",
        preparedAt: version === 4 ? "2030-10-20T08:30" : "2030-10-15T08:30",
        separators,
      },
      messages,
      corpusRegistries,
    );
    built.set(name, serializeData(data));
  }
  return built;
}

// --- compare -----------------------------------------------------------------------------------

/** The findings of StAEDI, in the words of the comparison. */
export function staediFindings(seen: Seen): Set<string> {
  const findings = new Set<string>();
  if (seen.fatal !== null) {
    const inSegment = /in segment ([A-Z0-9]{3})/.exec(seen.fatal)?.[1];
    if (seen.fatal.includes("Unexpected end of stream")) findings.add("end-of-file");
    else if (seen.fatal.startsWith("EDIStreamException: Error parsing input") && inSegment) {
      findings.add(`character@${inSegment}`);
    } else findings.add("unreadable");
  }
  for (const error of seen.errors) {
    const tag = error.tag ?? "?";
    if (error.code === "CONTROL_COUNT_DOES_NOT_MATCH_ACTUAL_COUNT") findings.add(`count@${tag}`);
    else if (error.code === "CONTROL_REFERENCE_MISMATCH") findings.add(`reference@${tag}`);
    else if (tag === "UNB") findings.add("value@UNB");
    else findings.add(`${error.code}@${tag}`);
  }
  return findings;
}

/** The findings of Libredi's validator without registries: the file and its envelopes. */
export function librediFindings(bytes: Uint8Array): Set<string> {
  const findings = new Set<string>();
  for (const issue of validate(bytes).issues) {
    if (issue.severity !== "error") continue;
    const tag = issue.position.tag ?? "?";
    switch (issue.code) {
      case "UNEXPECTED_END_OF_FILE":
        findings.add("end-of-file");
        break;
      case "INVALID_UNA":
        findings.add("unreadable");
        break;
      case "INVALID_CHARACTER":
        findings.add(`character@${tag}`);
        break;
      case "UNSUPPORTED_CHARSET":
      case "UNSUPPORTED_SYNTAX_VERSION":
        findings.add("value@UNB");
        break;
      case "UNT_COUNT_MISMATCH":
      case "UNE_COUNT_MISMATCH":
      case "UNZ_COUNT_MISMATCH":
        findings.add(`count@${issue.code.slice(0, 3)}`);
        break;
      case "UNT_REFERENCE_MISMATCH":
      case "UNE_REFERENCE_MISMATCH":
      case "UNZ_REFERENCE_MISMATCH":
        findings.add(`reference@${issue.code.slice(0, 3)}`);
        break;
      default:
        findings.add(`${issue.code}@${tag}`);
    }
  }
  return findings;
}

type Components = readonly string[];
type Normal = Components | { readonly repetitions: readonly Components[] };

/** Trailing empty components and elements do not count: `A:B:` is `A:B`, `X+` is `X`. */
function trimEnd<T>(items: readonly T[], empty: (item: T) => boolean): T[] {
  let end = items.length;
  while (end > 0 && empty(items[end - 1] as T)) end--;
  return items.slice(0, end);
}

const trimComponents = (components: readonly unknown[]): Components =>
  trimEnd(
    components.map((value) => (typeof value === "string" ? value : String(value))),
    (value) => value === "",
  );

function normalElement(element: unknown): Normal {
  if (typeof element === "string") return trimComponents([element]);
  if (Array.isArray(element)) return trimComponents(element);
  const { repetitions } = element as { repetitions: readonly (readonly unknown[])[] };
  return { repetitions: repetitions.map(trimComponents) };
}

export function normalSegments(
  segments: readonly { readonly tag: string; readonly elements?: readonly unknown[] }[],
): string[] {
  return segments.map((segment) => {
    const elements = trimEnd((segment.elements ?? []).map(normalElement), (element) =>
      Array.isArray(element) ? element.length === 0 : false,
    );
    return JSON.stringify([segment.tag, ...elements]);
  });
}

/** Libredi's segments of a file, as text. */
function librediSegments(bytes: Uint8Array): string[] {
  return parseInterchanges(bytes).interchanges.flatMap((interchange) =>
    normalSegments(
      interchangeData(interchange).segments as readonly { tag: string; elements?: ElementData[] }[],
    ),
  );
}

export interface FileComparison {
  readonly file: string;
  readonly differences: readonly string[];
}

/** What one of the two finds and the other does not: for a file written at random, a refusal. */
function unshared(file: string, theirs: Set<string>, ours: Set<string>): string[] {
  const only = (who: string, a: Set<string>, b: Set<string>) =>
    isGenerated(file)
      ? a.size > 0 && b.size === 0
        ? [`${who}-only: ${[...a].join(", ")}`]
        : []
      : [...a].filter((finding) => !b.has(finding)).map((f) => `${who}-only: ${f}`);
  return [...only("staedi", theirs, ours), ...only("libredi", ours, theirs)];
}

const isGenerated = (file: string): boolean => /\/generated-[0-9]+\.edi$/.test(file);

/** The differences between StAEDI and Libredi for one file. */
export function compareFile(seen: Seen, bytes: Uint8Array): FileComparison {
  const theirs = staediFindings(seen);
  const ours = librediFindings(bytes);
  const differences = unshared(seen.file, theirs, ours);
  if (seen.fatal === null && ours.size === 0) {
    const a = normalSegments(seen.segments);
    const b = librediSegments(bytes);
    const at = a.findIndex((segment, i) => segment !== b[i]);
    if (at !== -1 || a.length !== b.length) {
      const i = at === -1 ? Math.min(a.length, b.length) : at;
      differences.push(`segments`);
      console.error(`${seen.file}: segment ${i + 1}\n  StAEDI:  ${a[i]}\n  Libredi: ${b[i]}`);
    }
  }
  return { file: seen.file, differences: differences.sort() };
}

/** A file as the report names it: the interchanges built are in a temporary `built` folder. */
const shown = (file: string): string => file.replace(/^.*\/built\//, "built/");

function main(args: readonly string[]): number {
  const [command, first, second, third] = args;
  if (command === "build" && first !== undefined) {
    mkdirSync(first, { recursive: true });
    for (const [name, bytes] of builtInterchanges())
      writeFileSync(join(first, `${name}.edi`), bytes);
    return 0;
  }
  if (command === "generate" && first !== undefined) {
    mkdirSync(first, { recursive: true });
    for (let i = 0; i < Number(second); i++) {
      const { name, bytes } = generated(Number(third) + i);
      writeFileSync(join(first, `${name}.edi`), bytes);
    }
    return 0;
  }
  if (command !== "compare" || first === undefined) {
    console.error(
      "usage: oracle.ts build <folder> | generate <folder> <how many> <seed> | compare <results.jsonl> [known.json]",
    );
    return 2;
  }
  const knownPath = second ?? new URL("known-differences.json", import.meta.url).pathname;
  const known = JSON.parse(readFileSync(knownPath, "utf8")) as KnownDifference[];
  const lines = readFileSync(first, "utf8").split("\n").filter(Boolean);
  const results = lines.map((line) => {
    const seen = JSON.parse(line) as Seen;
    return compareFile(seen, new Uint8Array(readFileSync(seen.file)));
  });
  const isKnown = (file: string, difference: string) =>
    known.some((k) => file.endsWith(k.file) && k.difference === difference);
  const unexpected = results.flatMap((r) =>
    r.differences.filter((d) => !isKnown(r.file, d)).map((d) => `${shown(r.file)}: ${d}`),
  );
  const stale = known.filter(
    (k) => !results.some((r) => r.file.endsWith(k.file) && r.differences.includes(k.difference)),
  );
  const agreeing = results.filter((r) => r.differences.length === 0).length;
  const report = [
    "## StAEDI oracle",
    "",
    `${results.length} files read by both; ${agreeing} with the same verdict and segments, ` +
      `${results.length - agreeing} with known differences.`,
    "",
    "| File | Difference | Reason |",
    "| --- | --- | --- |",
    ...results.flatMap((r) =>
      r.differences.map((d) => {
        const reason = known.find((k) => r.file.endsWith(k.file) && k.difference === d)?.reason;
        return `| ${shown(r.file)} | ${d} | ${reason ?? "**not explained**"} |`;
      }),
    ),
    "",
    ...(unexpected.length > 0 ? ["New differences:", ...unexpected.map((u) => `- ${u}`), ""] : []),
    ...(stale.length > 0
      ? [
          "Listed differences that no longer happen (remove them):",
          ...stale.map((s) => `- ${s.file}: ${s.difference}`),
          "",
        ]
      : []),
  ].join("\n");
  process.stdout.write(`${report}\n`);
  if (process.env["GITHUB_STEP_SUMMARY"])
    writeFileSync(process.env["GITHUB_STEP_SUMMARY"], report, { flag: "a" });
  return unexpected.length > 0 || stale.length > 0 ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = main(process.argv.slice(2));
