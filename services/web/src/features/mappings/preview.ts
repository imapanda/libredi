import {
  compileMapping,
  type Finding,
  type Mapping,
  MappingError,
  type MappingErrorData,
} from "@libredi/mapping";

/*
 * Runs a mapping on one input for the preview, with the pure evaluator of @libredi/mapping: the
 * code the translator runs, with its limits. In the browser it runs in a Web Worker, so that a
 * slow expression does not freeze the page, and a worker that does not answer in time is
 * stopped and replaced. Where there is no Worker (the tests), it runs in place.
 */

export type PreviewResult =
  | { readonly ok: true; readonly output: Record<string, unknown> }
  | { readonly ok: false; readonly error: MappingErrorData };

export interface PreviewRunner {
  run(mapping: Mapping, input: unknown): Promise<PreviewResult>;
  /** What is probably wrong in the mapping; undefined when it cannot be told in time. */
  lint(mapping: Mapping): Promise<readonly Finding[] | undefined>;
  close(): void;
}

/** One run, in this thread. */
export async function runInPlace(mapping: Mapping, input: unknown): Promise<PreviewResult> {
  try {
    return { ok: true, output: await compileMapping(mapping).run(input) };
  } catch (error) {
    if (error instanceof MappingError) return { ok: false, error: error.toData() };
    return {
      ok: false,
      error: { code: "EXPRESSION_FAILED", message: String(error), field: null, position: null },
    };
  }
}

/** A message to the worker, and its answer. */
export type PreviewRequest = { readonly id: number; readonly mapping: Mapping } & (
  | { readonly type: "run"; readonly input: unknown }
  | { readonly type: "lint" }
);
export type PreviewAnswer = { readonly id: number } & (
  | { readonly result: PreviewResult }
  | { readonly findings: readonly Finding[] }
);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The request of a message the worker received, or undefined for anything it must ignore.
 *
 * The origin: a dedicated worker only receives messages from the page that created it, and the
 * browser gives them an empty `origin`; a message from any other origin than the page's own is
 * not one of ours. The shape: a run or a lint, a whole id, a mapping with its fields, and for a run
 * an input. Nothing else is evaluated, so a stray message cannot make the worker run anything.
 */
export function previewRequestOf(
  event: { readonly origin: string; readonly data: unknown },
  ownOrigin: string,
): PreviewRequest | undefined {
  if (event.origin !== "" && event.origin !== ownOrigin) return undefined;
  const data = event.data;
  if (!isRecord(data) || !Number.isSafeInteger(data["id"])) return undefined;
  if (data["type"] !== "lint" && (data["type"] !== "run" || !("input" in data))) return undefined;
  const mapping = data["mapping"];
  if (!isRecord(mapping) || !isRecord(mapping["fields"])) return undefined;
  return data as unknown as PreviewRequest;
}

/** Past this, the worker is stopped: a single step that never ends is out of reach of the limits. */
const HARD_LIMIT_MS = 3000;

/** What a worker that was stopped leaves without an answer. */
type Stopped = { readonly stopped: string };

type Asked =
  | { readonly type: "run"; readonly mapping: Mapping; readonly input: unknown }
  | { readonly type: "lint"; readonly mapping: Mapping };

/** One worker, which answers in the order it is asked, and is replaced when it takes too long. */
function lane() {
  let worker: Worker | undefined;
  let next = 0;
  const pending = new Map<number, (answer: PreviewAnswer | Stopped) => void>();
  const start = (): Worker => {
    const created = new Worker(new URL("./preview.worker.ts", import.meta.url), { type: "module" });
    created.addEventListener("message", (event: MessageEvent<PreviewAnswer>) => {
      pending.get(event.data.id)?.(event.data);
    });
    return created;
  };
  const stop = (why: string) => {
    worker?.terminate();
    worker = undefined;
    for (const answer of [...pending.values()]) answer({ stopped: why });
  };
  return {
    ask: (asked: Asked): Promise<PreviewAnswer | Stopped> => {
      worker ??= start();
      const id = next++;
      const current = worker;
      return new Promise((resolve) => {
        const settle = (answer: PreviewAnswer | Stopped) => {
          clearTimeout(timer);
          pending.delete(id);
          resolve(answer);
        };
        const timer = setTimeout(() => {
          settle({ stopped: `The document took longer than ${HARD_LIMIT_MS} ms.` });
          stop("The preview was stopped.");
        }, HARD_LIMIT_MS);
        pending.set(id, settle);
        current.postMessage({ ...asked, id } satisfies PreviewRequest);
      });
    },
    close: () => stop("The preview is closed."),
  };
}

function workerRunner(): PreviewRunner {
  // Two workers: a lint that takes its time never stops the preview someone is looking at.
  const runs = lane();
  const lints = lane();
  return {
    async run(mapping, input) {
      const answer = await runs.ask({ type: "run", mapping, input });
      if ("result" in answer) return answer.result;
      const message = "stopped" in answer ? answer.stopped : "The preview gave no result.";
      return { ok: false, error: { code: "TIMEOUT", message, field: null, position: null } };
    },
    async lint(mapping) {
      const answer = await lints.ask({ type: "lint", mapping });
      return "findings" in answer ? answer.findings : undefined;
    },
    close() {
      runs.close();
      lints.close();
    },
  };
}

/** The runner of the preview: a worker in a browser, in place without one. */
export function createPreviewRunner(): PreviewRunner {
  if (typeof Worker !== "undefined") return workerRunner();
  return {
    run: runInPlace,
    // Loaded when asked: it brings the schemas of the canonical documents, which the worker has.
    lint: async (mapping) => (await import("./lint.ts")).findingsOf(mapping),
    close: () => {},
  };
}
