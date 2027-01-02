import { randomBytes } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,

  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { say } from "@libredi/mcp-text";
import { parse } from "yaml";
import { readRegularFile, ToolProblem } from "./files.ts";

/*
 * Drafts of mappings written by an AI assistant from a partner's specification (#144, #145):
 *
 * - they are written only in the drafts folder the user gave the server (`--drafts`), never next
 *   to the mappings in use, and only by the tools of this module;
 * - every field that reads the input says how sure its author is and cites the page of the
 *   specification it comes from, so that a person can check it;
 * - nothing here promotes a draft: a person reviews REVIEW.md and promotes it, with the tools of
 *   Libredi that the assistant is not given.
 */

/** The largest specification read, in bytes. */
export const MAX_SPEC_BYTES = 4 * 1024 * 1024;

/** A specification as text, cut into pages at form feeds (as `pdftotext -layout` writes them). */
export interface Specification {
  /** The name of the file, which `specRef.source` must repeat. */
  readonly name: string;
  readonly pages: readonly string[];
}

export async function readSpecification(file: string): Promise<Specification> {
  const bytes = await readRegularFile(file, MAX_SPEC_BYTES, say`The specification`);
  if (bytes.subarray(0, 5).toString("latin1") === "%PDF-") {
    throw new ToolProblem(
      say`This is a PDF. Take it in with ingest_specification, which turns it into text page by page on this machine, and read the text it gives; or convert it yourself with its pages kept, for example \`pdftotext -layout guide.pdf guide.txt\`.`,
    );
  }
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes).replaceAll("\r\n", "\n");
  const pages = text.split("\f");
  // A form feed at the very end opens no page.
  if (pages.length > 1 && (pages.at(-1) as string).trim() === "") pages.pop();
  return { name: basename(file), pages };
}

/** A name for a draft: its folder in the drafts folder. */
const DRAFT_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** The folder of the files taken in (ingest.ts), beside the drafts: not a name for a draft. */
export const SOURCES = "sources";

export function checkDraftName(name: string): void {
  if (!DRAFT_NAME.test(name) || name === SOURCES) {
    throw new ToolProblem(
      say`A name is 1 to 64 lower case letters, digits and dashes, starting with a letter or a digit, such as sample-retail-orders (and not sources).`,
    );
  }
}

interface Field {
  expression?: unknown;
  forEach?: unknown;
  fields?: Record<string, Field>;
  confidence?: unknown;
  specRef?: { source?: unknown; location?: unknown };
  note?: unknown;
}

/** One field of a draft, as REVIEW.md lists it. */
export interface ReviewedField {
  readonly path: string;
  readonly confidence: "high" | "medium" | "low";
  readonly page: number;
  readonly location: string;
  readonly note: string | undefined;
}

/** An expression that is a constant: it reads nothing of the input, so it cites nothing. */
const LITERAL = /^\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|-?\d+(?:\.\d+)?|true|false|null)\s*$/;

/** The page a location cites: `page 12`, `p. 12`, `pages 12-13` (the first). */
const PAGE = /\b(?:pages?|p\.)\s*(\d{1,5})\b/i;

/**
 * The fields of a draft that read the input, with their confidence and the page they cite. Throws
 * a ToolProblem listing every field without a confidence, without a reference to this
 * specification, or citing a page it does not have.
 */
export function reviewFields(mapping: unknown, specification: Specification): ReviewedField[] {
  const fields = (mapping as { fields?: Record<string, Field> } | null)?.fields;
  if (fields === undefined || fields === null || typeof fields !== "object") {
    throw new ToolProblem(say`The draft has no fields.`);
  }
  const reviewed: ReviewedField[] = [];
  const problems: string[] = [];
  const walk = (group: Record<string, Field>, prefix: string) => {
    for (const [key, field] of Object.entries(group)) {
      const path = prefix === "" ? key : `${prefix}.${key}`;
      const readsInput =
        (typeof field.expression === "string" && !LITERAL.test(field.expression)) ||
        field.forEach !== undefined;
      if (readsInput) {
        const confidence = field.confidence;
        const source = field.specRef?.source;
        const location = field.specRef?.location;
        const page = typeof location === "string" ? Number(PAGE.exec(location)?.[1]) : Number.NaN;
        if (confidence !== "high" && confidence !== "medium" && confidence !== "low") {
          problems.push(`${path}: no confidence (high, medium or low)`);
        } else if (source !== specification.name) {
          problems.push(
            `${path}: specRef.source must be the specification read, "${specification.name}"`,
          );
        } else if (!Number.isInteger(page) || page < 1 || page > specification.pages.length) {
          problems.push(
            `${path}: specRef.location must cite a page of the specification, such as "page 3, table 2" (it has ${specification.pages.length} page${specification.pages.length === 1 ? "" : "s"})`,
          );
        } else {
          reviewed.push({
            path,
            confidence,
            page,
            location: location as string,
            note: typeof field.note === "string" ? field.note : undefined,
          });
        }
      }
      if (field.fields !== undefined) walk(field.fields, path);
    }
  };
  walk(fields, "");
  if (problems.length > 0) {
    throw new ToolProblem(
      say`Every field that reads the input must say how sure it is and cite the page of the specification it comes from. Fix those of the data and draft again.`,
      problems.map((p) => `- ${p}`).join("\n"),
    );
  }
  return reviewed;
}

/**
 * Text from the draft or the specification, in a Markdown table cell: only text there, whatever it
 * holds (a comment that would hide the rows after it, a link, emphasis).
 */
const cell = (text: string) =>
  text
    .slice(0, 300)
    .replace(/[\r\n]+/g, " ")
    .replace(/[\\`*_[\]<>|~&!]/g, "\\$&");
/** The same between backticks, where nothing is escaped but the bar of the table. */
const code = (text: string) =>
  text
    .slice(0, 300)
    .replace(/[\r\n`]+/g, " ")
    .replaceAll("|", "\\|");

/** The review a person reads is a page, not a book. */
const MAX_REVIEW_BYTES = 4 * 1024 * 1024;

const MARKER = "<!-- libredi draft review -->";

/** REVIEW.md: what a person must check before promoting the draft, low confidence first. */
export function reviewDocument(
  name: string,
  specification: Specification,
  fields: readonly ReviewedField[],
): string {
  const order = { low: 0, medium: 1, high: 2 } as const;
  const sorted = [...fields].sort(
    (a, b) => order[a.confidence] - order[b.confidence] || a.path.localeCompare(b.path),
  );
  const low = fields.filter((field) => field.confidence === "low").length;
  return [
    MARKER,
    `# Review of the draft ${name}`,
    "",
    `Drafted by an AI assistant from **${cell(specification.name)}**. It is a draft for the test environment: nothing`,
    "uses it until a person has reviewed it and promoted it. The assistant cannot promote it.",
    "",
    low > 0
      ? `**${low} field${low === 1 ? "" : "s"} of low confidence**: each blocks promotion until a person checks it against the page cited, then raises its confidence or rewrites it.`
      : "No field of low confidence. Check the medium ones against the pages cited.",
    "",
    "| Field | Confidence | Specification | Note |",
    "| --- | --- | --- | --- |",
    ...sorted.map(
      (field) =>
        `| \`${code(field.path)}\` | ${field.confidence === "low" ? "**low**" : field.confidence} | page ${field.page}: ${cell(field.location)} | ${cell(field.note ?? "")} |`,
    ),
    "",
    "## Fixtures",
    "",
    "Not run yet: run them with the tool run_draft_fixtures, or `libredi test mapping.yaml`.",
    "",
  ].join("\n");
}

/** The drafts folder: where, and only where, the draft tools write. */
export class Drafts {
  readonly root: string;

  private constructor(root: string) {
    this.root = root;
  }

  static async open(path: string, cwd: string): Promise<Drafts> {
    const real = await realpath(resolve(cwd, path)).catch(() => {
      throw new ToolProblem(say`The drafts folder does not exist: create it first.`, path);
    });
    if (!(await stat(real)).isDirectory())
      throw new ToolProblem(say`The drafts folder is not a folder.`, path);
    const drafts = new Drafts(real);
    await drafts.subfolder(real, SOURCES);
    return drafts;
  }

  /** Where the files of partners are taken in (ingest.ts): the tools may read them. */
  get sourcesRoot(): string {
    return join(this.root, SOURCES);
  }

  /** The folder of the files taken in under `name`, which must not be a link. */
  async sources(name: string, create: boolean): Promise<string> {
    checkDraftName(name);
    if (
      !create &&
      (await lstat(join(this.sourcesRoot, name)).catch(() => undefined)) === undefined
    ) {
      throw new ToolProblem(say`Nothing was taken in under this name.`, name);
    }
    return this.subfolder(this.sourcesRoot, name);
  }

  /**
   * A folder of the files of a partner in `parent`, created if needed; never a link, and for its
   * owner only (mode 700): one that exists with a wider mode is tightened, or refused.
   */
  async subfolder(parent: string, name: string): Promise<string> {
    const folder = join(parent, name);
    let info = await lstat(folder).catch(() => undefined);
    if (info === undefined) {
      try {
        await mkdir(folder, { mode: 0o700 });
        return folder;
      } catch (error) {
        // A call made at the same time created it first: it is checked like one that was there.
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        info = await lstat(folder);
      }
    }
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new ToolProblem(say`This is not a folder: it is left alone.`, folder);
    }
    if ((info.mode & 0o077) !== 0) {
      await chmod(folder, 0o700).catch(() => {
        throw new ToolProblem(
          say`This folder can be read by other users and its mode cannot be changed: make it private (chmod 700) and try again.`,
          folder,
        );
      });
    }
    return folder;
  }

  /** The folder of a draft, which must not be a link; created when `create`. */
  async folder(name: string, create: boolean): Promise<string> {
    checkDraftName(name);
    const folder = join(this.root, name);
    const info = await lstat(folder).catch(() => undefined);
    if (info === undefined) {
      if (!create)
        throw new ToolProblem(say`There is no draft of this name in the drafts folder.`, name);
      await mkdir(folder, { mode: 0o700 });
    } else if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new ToolProblem(
        say`What has this name in the drafts folder is not the folder of a draft.`,
        name,
      );
    }
    return folder;
  }

  /** Whether a draft exists, and was written by these tools (its REVIEW.md has the marker). */
  async isDraft(name: string): Promise<boolean | undefined> {
    checkDraftName(name);
    const there = await lstat(join(this.root, name)).catch(() => undefined);
    if (there === undefined) return undefined;
    // A link, or a page no tool wrote: what has this name is not a draft of theirs.
    const review = await this.review(join(this.root, name)).catch(() => "");
    return review.startsWith(MARKER);
  }

  /** The REVIEW.md of a draft's folder, never read through a link. */
  async review(folder: string): Promise<string> {
    const bytes = await readRegularFile(
      join(folder, "REVIEW.md"),
      MAX_REVIEW_BYTES,
      say`The review of the draft`,
    );
    return bytes.toString("utf8");
  }

  /** Writes a file of a draft whole or not at all, never through a link. */
  async write(folder: string, file: string, text: string | Uint8Array): Promise<void> {
    const target = join(folder, file);
    const existing = await lstat(target).catch(() => undefined);
    if (existing?.isSymbolicLink() || (existing !== undefined && !existing.isFile())) {
      throw new ToolProblem(
        say`This file of the draft is not a plain file: it is left alone.`,
        file,
      );
    }
    const temporary = join(folder, `.${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
    try {
      await writeFile(temporary, text, { mode: 0o600, flag: "wx" });
      await rename(temporary, target);
    } catch (error) {
      // No half-written copy of a partner's file is left behind.
      await rm(temporary, { force: true });
      throw error;
    }
  }
}

/** Replaces the Fixtures section of a REVIEW.md with the summary of a run. */
export function withFixtures(review: string, summary: string): string {
  const at = review.indexOf("\n## Fixtures\n");
  const head = at === -1 ? review.trimEnd() : review.slice(0, at);
  return `${head}\n\n## Fixtures\n\n${summary.trim()}\n`;
}

/** The YAML of a draft, parsed; a ToolProblem when it is not YAML. */
export function parseDraft(text: string): unknown {
  try {
    return parse(text, { maxAliasCount: 0 });
  } catch (error) {
    throw new ToolProblem(
      say`The mapping is not valid YAML: the data says where.`,
      (error as Error).message,
    );
  }
}
