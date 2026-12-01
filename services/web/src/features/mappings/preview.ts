import {
  compileMapping,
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
export interface PreviewRequest {
  readonly type: "run";
  readonly id: number;
  readonly mapping: Mapping;
  readonly input: unknown;
}
export interface PreviewAnswer {
  readonly id: number;
  readonly result: PreviewResult;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The request of a message the worker received, or undefined for anything it must ignore.
 *
 * The origin: a dedicated worker only receives messages from the page that created it, and the
 * browser gives them an empty `origin`; a message from any other origin than the page's own is
 * not one of ours. The shape: a run, a whole id, a mapping with its fields, and an input. Nothing
 * else is evaluated, so a stray message cannot make the worker run anything.
 */
export function previewRequestOf(
  event: { readonly origin: string; readonly data: unknown },
  ownOrigin: string,
): PreviewRequest | undefined {
  if (event.origin !== "" && event.origin !== ownOrigin) return undefined;
  const data = event.data;
  if (!isRecord(data) || data["type"] !== "run" || !Number.isSafeInteger(data["id"])) {
    return undefined;
  }
  const mapping = data["mapping"];
  if (!isRecord(mapping) || !isRecord(mapping["fields"]) || !("input" in data)) return undefined;
  return data as unknown as PreviewRequest;
}

/** Past this, the worker is stopped: a single step that never ends is out of reach of the limits. */
const HARD_LIMIT_MS = 3000;

function workerRunner(): PreviewRunner {
  let worker: Worker | undefined;
  let next = 0;
  const pending = new Map<number, (result: PreviewResult) => void>();
  const start = (): Worker => {
    const created = new Worker(new URL("./preview.worker.ts", import.meta.url), { type: "module" });
    created.addEventListener("message", (event: MessageEvent<PreviewAnswer>) => {
      pending.get(event.data.id)?.(event.data.result);
      pending.delete(event.data.id);
    });
    return created;
  };
  const fail = (message: string): PreviewResult => ({
    ok: false,
    error: { code: "TIMEOUT", message, field: null, position: null },
  });
  return {
    run(mapping, input) {
      worker ??= start();
      const id = next++;
      const current = worker;
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (!pending.has(id)) return;
          pending.delete(id);
          current.terminate();
          if (worker === current) worker = undefined;
          for (const [other, answer] of pending) {
            answer(fail("The preview was stopped."));
            pending.delete(other);
          }
          resolve(fail(`The document took longer than ${HARD_LIMIT_MS} ms.`));
        }, HARD_LIMIT_MS);
        pending.set(id, (result) => {
          clearTimeout(timer);
          resolve(result);
        });
        current.postMessage({ type: "run", id, mapping, input } satisfies PreviewRequest);
      });
    },
    close() {
      worker?.terminate();
      worker = undefined;
    },
  };
}

/** The runner of the preview: a worker in a browser, in place without one. */
export function createPreviewRunner(): PreviewRunner {
  if (typeof Worker === "undefined") return { run: runInPlace, close: () => {} };
  return workerRunner();
}
