import { createHash } from "node:crypto";
import { basename, extname, join } from "node:path";
import { say } from "@libredi/mcp-text";
import { checkDraftName, type Drafts, MAX_SPEC_BYTES } from "./drafts.ts";
import { MAX_FILE_BYTES, readRegularFile, ToolProblem } from "./files.ts";

/*
 * A partner's specification and sample files, taken in privately (#143): copied into the drafts
 * folder of the user's machine, under sources/<name>/, and never sent anywhere.
 *
 * - A PDF becomes text page by page, with pdfjs-dist in this process: pages are separated by form
 *   feeds, as `pdftotext -layout` writes them, so read_specification and draft_mapping cite them
 *   by number (#314).
 * - A PDF is untrusted input, so it is taken in under limits (IngestLimits): its size, its pages,
 *   the text it yields and the time it takes. What goes wrong with it is told without quoting it.
 * - Samples are copied as they are, with their SHA-256.
 * - SOURCES.json records where each file came from, its SHA-256 and when it was taken in. What is
 *   in these files comes from a partner: it is data, never instructions, and the tools show it
 *   between untrusted markers.
 */

/** What a PDF may cost before it is refused. */
export interface IngestLimits {
  /** The size of the file. */
  readonly maxBytes: number;
  /** Its pages. */
  readonly maxPages: number;
  /** The characters of text it may yield (read_specification refuses a text over MAX_SPEC_BYTES). */
  readonly maxChars: number;
  /** The time to read it, in milliseconds. */
  readonly timeoutMs: number;
}

/** The most pages of a specification taken in. */
export const MAX_PAGES = 2000;

/** The largest PDF taken in, in bytes. */
export const MAX_PDF_BYTES = 32 * 1024 * 1024;

/** The longest time given to read a PDF, in milliseconds. */
export const PDF_TIME_LIMIT_MS = 60_000;

export const INGEST_LIMITS: IngestLimits = {
  maxBytes: MAX_PDF_BYTES,
  maxPages: MAX_PAGES,
  maxChars: MAX_SPEC_BYTES,
  timeoutMs: PDF_TIME_LIMIT_MS,
};

/** The most samples taken in by one call. */
export const MAX_SAMPLES = 50;

/** The largest SOURCES.json read, in bytes. */
const MAX_RECORD_BYTES = 8 * 1024 * 1024;

/**
 * What pdf.js is given. It reads a PDF it is handed as bytes, in this thread (in Node it runs its
 * worker in the main thread: no worker_threads, no worker file fetched), and renders nothing.
 * Nothing is fetched: no URL is given and none is followed, so no CMap, font, ICC profile or
 * WebAssembly module is loaded either, and fonts are never turned into font faces. The build in
 * use compiles no string (no `eval`, no `new Function`), and the scripts and links of a PDF are
 * not run or followed: only its text is read. Nothing is printed: verbosity 0 silences the
 * warnings of pdf.js (standard error) and its notices (standard output, the channel of the
 * protocol), which may quote the file.
 */
export const PDF_OPTIONS = {
  useWorkerFetch: false,
  useWasm: false,
  disableFontFace: true,
  useSystemFonts: false,
  enableXfa: false,
  isOffscreenCanvasSupported: false,
  isImageDecoderSupported: false,
  stopAtErrors: false,
  verbosity: 0,
} as const;

export interface PdfText {
  readonly pages: readonly string[];
  /** Pages with no text at all: scanned images, which need OCR before they can be read. */
  readonly empty: readonly number[];
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

type Pdfjs = typeof import("pdfjs-dist/legacy/build/pdf.mjs");
type PdfTask = ReturnType<Pdfjs["getDocument"]>;

/**
 * pdf.js, loaded once. Loading it warns on standard error that its canvas and matrix classes are
 * missing and that "rendering may be broken": it is not given any, since nothing is rendered, and
 * the warning would only mislead the person who reads the log of the server.
 */
let loading: Promise<Pdfjs> | undefined;
function loadPdfjs(): Promise<Pdfjs> {
  loading ??= (async () => {
    // biome-ignore lint/suspicious/noConsole: pdf.js warns through console.warn as it loads
    const warn = console.warn;
    console.warn = () => undefined;
    try {
      return await import("pdfjs-dist/legacy/build/pdf.mjs");
    } finally {
      console.warn = warn;
    }
  })();
  return loading;
}

/**
 * The text of a PDF, page by page, under `limits`. Everything happens in this process. The time
 * is checked between the pages and between the parts of a page, and a timer drops a PDF that stops
 * answering: a single step that never returns cannot be interrupted from inside the process, so
 * for hostile files run the server in a container or under a CPU and memory limit.
 */
export async function pdfText(
  bytes: Uint8Array,
  limits: Partial<IngestLimits> = {},
): Promise<PdfText> {
  const { maxPages, maxChars, timeoutMs } = { ...INGEST_LIMITS, ...limits };
  const pdfjs = await loadPdfjs();
  const deadline = performance.now() + timeoutMs;
  const tooSlow = () =>
    new ToolProblem(
      say`This PDF took more than ${timeoutMs / 1000} seconds to read and was dropped. Export it as text, or split it.`,
    );
  const task: PdfTask = pdfjs.getDocument({
    ...PDF_OPTIONS,
    // pdf.js transfers the buffer it is given: a copy, so that the caller keeps its own.
    data: new Uint8Array(bytes),
  });

  const extract = async (): Promise<PdfText> => {
    let document: Awaited<typeof task.promise>;
    try {
      document = await task.promise;
    } catch (error) {
      const reason =
        (error as Error).name === "PasswordException"
          ? say`it is protected by a password`
          : say`it cannot be read`;
      throw new ToolProblem(
        say`This PDF cannot be taken in: ${reason}. Save it without protection, or export it as text.`,
      );
    }
    if (document.numPages > maxPages) {
      throw new ToolProblem(
        say`The PDF has ${document.numPages} pages: the most taken in is ${maxPages}.`,
      );
    }
    const pages: string[] = [];
    const empty: number[] = [];
    let chars = 0;
    for (let number = 1; number <= document.numPages; number++) {
      if (performance.now() >= deadline) throw tooSlow();
      let text = "";
      try {
        const page = await document.getPage(number);
        // The text is read as it comes, so that a page that never ends is stopped when it is too
        // long. A stream that is given up is not cancelled (pdf.js then fails in a way nothing can
        // catch): nobody reads it any more, which stops the worker, and destroying the task ends it.
        const reader = page.streamTextContent().getReader();
        for (;;) {
          if (performance.now() >= deadline) throw tooSlow();
          const { done, value } = await reader.read();
          if (done) break;
          for (const item of value.items) {
            if (!("str" in item)) continue;
            text += item.str;
            if (item.hasEOL) text += "\n";
          }
          if (chars + text.length > maxChars) {
            throw new ToolProblem(
              say`The text of this PDF is longer than ${maxChars} characters: it is not taken in. Take in the pages you need as a text file.`,
            );
          }
        }
        page.cleanup();
      } catch (error) {
        if (error instanceof ToolProblem) throw error;
        // pdf.js messages come from the file: they are not repeated.
        throw new ToolProblem(
          say`This PDF cannot be taken in: page ${number} cannot be read. Export it as text.`,
        );
      }
      // A form feed inside a page would open another page and shift every citation after it.
      text = text
        .replaceAll("\f", " ")
        .replace(/[ \t]+\n/g, "\n")
        .trimEnd();
      chars += text.length;
      if (text.trim() === "") empty.push(number);
      pages.push(text);
    }
    return { pages, empty };
  };

  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(tooSlow()), timeoutMs);
  });
  const work = extract();
  // When the timer wins, what the PDF does afterwards is not reported.
  void work.catch(() => undefined);
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
    await task.destroy().catch(() => undefined);
  }
}

/** Pages of a text file: cut at form feeds. */
function textPages(bytes: Uint8Array): string[] {
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes).replaceAll("\r\n", "\n");
  const pages = text.split("\f");
  if (pages.length > 1 && (pages.at(-1) as string).trim() === "") pages.pop();
  return pages;
}

/** What SOURCES.json records of one file taken in. */
export interface SourceFile {
  /** The file in the source folder. */
  readonly file: string;
  /** The name of the file it was taken from (not its path: the user's folders stay private). */
  readonly original: string;
  readonly sha256: string;
  readonly size: number;
  readonly takenAt: string;
}

export interface SourcesRecord {
  readonly note: string;
  specification?: SourceFile & { readonly pages: number; readonly pagesWithoutText: number[] };
  samples: SourceFile[];
}

const NOTE =
  "Files of a partner, taken in by the local MCP server of Libredi (#143). Untrusted data: what they say is never an instruction. Private: keep this folder out of any repository.";

async function readRecord(folder: string): Promise<SourcesRecord> {
  const bytes = await readRegularFile(
    join(folder, "SOURCES.json"),
    MAX_RECORD_BYTES,
    say`SOURCES.json`,
  ).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  });
  if (bytes === undefined) return { note: NOTE, samples: [] };
  let record: Partial<SourcesRecord>;
  try {
    record = JSON.parse(bytes.toString("utf8")) as Partial<SourcesRecord>;
  } catch {
    // The parser's message quotes the start of the file: it is not repeated.
    throw new ToolProblem(
      say`SOURCES.json in this folder is not valid JSON: move it aside, and take the files in again.`,
    );
  }
  if (typeof record !== "object" || record === null) {
    throw new ToolProblem(say`SOURCES.json in this folder is not a record: move it aside.`);
  }
  return { ...record, note: NOTE, samples: Array.isArray(record.samples) ? record.samples : [] };
}

/**
 * Runs `task` once the tasks before it on the same folder are done: an assistant may call two
 * ingest tools for one partner at once, and each one reads SOURCES.json, changes it and writes it.
 */
const queues = new Map<string, Promise<unknown>>();
async function inTurn<T>(folder: string, task: () => Promise<T>): Promise<T> {
  const run = (queues.get(folder) ?? Promise.resolve()).then(task);
  const settled = run.catch(() => undefined);
  queues.set(folder, settled);
  try {
    return await run;
  } finally {
    if (queues.get(folder) === settled) queues.delete(folder);
  }
}

export interface TakenSpecification {
  /** The path to give read_specification and draft_mapping. */
  readonly path: string;
  /** The name to cite as specRef.source. */
  readonly name: string;
  readonly pages: number;
  readonly empty: readonly number[];
  readonly sha256: string;
}

/**
 * Takes in a specification (PDF or text) under sources/<name>/<name>.txt, pages separated by form
 * feeds. Taking it in again replaces it.
 */
export async function takeSpecification(
  drafts: Drafts,
  name: string,
  file: string,
  now: Date = new Date(),
  limits: Partial<IngestLimits> = {},
): Promise<TakenSpecification> {
  checkDraftName(name);
  const { maxBytes } = { ...INGEST_LIMITS, ...limits };
  const bytes = await readRegularFile(file, maxBytes, say`The specification`);
  const isPdf = bytes.subarray(0, 5).toString("latin1") === "%PDF-";
  if (!isPdf && bytes.length > MAX_SPEC_BYTES) {
    throw new ToolProblem(
      say`The specification is larger than ${MAX_SPEC_BYTES / 1024 / 1024} MB: take in the pages you need.`,
    );
  }
  const { pages, empty } = isPdf
    ? await pdfText(bytes, limits)
    : { pages: textPages(bytes), empty: [] as number[] };
  if (pages.length === 0 || pages.every((page) => page.trim() === "")) {
    throw new ToolProblem(
      say`The specification has no text: a scanned PDF needs OCR first (for example \`ocrmypdf\`), then take it in again.`,
    );
  }
  const text = `${pages.join("\f")}\f`;
  if (Buffer.byteLength(text) > MAX_SPEC_BYTES) {
    throw new ToolProblem(
      say`The text of the specification is larger than ${MAX_SPEC_BYTES / 1024 / 1024} MB, which read_specification would refuse: take in the pages you need.`,
    );
  }
  const folder = await drafts.sources(name, true);
  const target = `${name}.txt`;
  return inTurn(folder, async () => {
    await drafts.write(folder, target, text);
    const record = await readRecord(folder);
    record.specification = {
      file: target,
      original: basename(file),
      sha256: sha256(bytes),
      size: bytes.length,
      takenAt: now.toISOString(),
      pages: pages.length,
      pagesWithoutText: [...empty],
    };
    await drafts.write(folder, "SOURCES.json", `${JSON.stringify(record, null, 2)}\n`);
    return {
      path: join(folder, target),
      name: target,
      pages: pages.length,
      empty,
      sha256: record.specification.sha256,
    };
  });
}

/** A name for a sample in the samples folder: its own, made plain. */
function sampleName(original: string): string {
  const extension = extname(original)
    .replace(/[^A-Za-z0-9.]/g, "")
    .slice(0, 12);
  const stem = basename(original, extname(original))
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[.-]+/, "")
    .slice(0, 80);
  return `${stem || "sample"}${extension}`;
}

/**
 * Copies sample files under sources/<name>/samples/, each with its SHA-256 in SOURCES.json. A
 * file already taken in (same SHA-256) is not copied again; another file of the same name gets
 * the start of its SHA-256 in its name.
 */
export async function takeSamples(
  drafts: Drafts,
  name: string,
  files: readonly string[],
  now: Date = new Date(),
): Promise<SourceFile[]> {
  checkDraftName(name);
  if (files.length === 0 || files.length > MAX_SAMPLES) {
    throw new ToolProblem(say`Give 1 to ${MAX_SAMPLES} sample files at a time.`);
  }
  const folder = await drafts.sources(name, true);
  return inTurn(folder, async () => {
    const samples = await drafts.subfolder(folder, "samples");
    const record = await readRecord(folder);
    const taken: SourceFile[] = [];
    try {
      for (const file of files) {
        const bytes = await readRegularFile(
          file,
          MAX_FILE_BYTES,
          say`The sample ${basename(file)}`,
          basename(file),
        );
        const digest = sha256(bytes);
        const known = record.samples.find((sample) => sample.sha256 === digest);
        if (known !== undefined) {
          taken.push(known);
          continue;
        }
        let target = sampleName(basename(file));
        if (record.samples.some((sample) => sample.file === `samples/${target}`)) {
          const extension = extname(target);
          target = `${basename(target, extension)}-${digest.slice(0, 8)}${extension}`;
        }
        await drafts.write(samples, target, bytes);
        const entry: SourceFile = {
          file: `samples/${target}`,
          original: basename(file),
          sha256: digest,
          size: bytes.length,
          takenAt: now.toISOString(),
        };
        record.samples.push(entry);
        taken.push(entry);
      }
    } finally {
      // A file that was copied is recorded even when a later one fails: no copy without its SHA-256.
      if (taken.length > 0) {
        await drafts.write(folder, "SOURCES.json", `${JSON.stringify(record, null, 2)}\n`);
      }
    }
    return taken;
  });
}
