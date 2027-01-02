import { compileMapping, type Mapping, MappingError } from "@libredi/mapping";
import { MappingFailed, type Translator } from "@libredi/worker/pipeline";
import type { Simulation } from "../core/simulation.ts";
import type { SimArchive } from "./archive.ts";
import { sha256Of, textOf } from "./files.ts";

const encoder = new TextEncoder();

/** The outputs of a mapping are always the same for one input: computed once for all the runs. */
const outputs = new Map<string, Uint8Array>();
const names = new WeakMap<Mapping, string>();

async function evaluate(mapping: Mapping, sha256: string, input: Uint8Array): Promise<Uint8Array> {
  let name = names.get(mapping);
  if (name === undefined) {
    name = sha256Of(encoder.encode(JSON.stringify(mapping)));
    names.set(mapping, name);
  }
  const key = `${name} ${sha256}`;
  let output = outputs.get(key);
  if (output === undefined) {
    output = encoder.encode(
      JSON.stringify(await compileMapping(mapping).run(JSON.parse(textOf(input)))),
    );
    if (outputs.size > 20_000) outputs.clear();
    outputs.set(key, output);
  }
  return output;
}

/**
 * The translator service as the worker calls it: the real evaluator, behind a request that can
 * fail, be slow or go unanswered, and that the worker gives up after 30 s.
 */
export class SimTranslator implements Translator {
  /**
   * The documents it fails on, each time, by something they hold, until someone mends it: with an
   * error, or by the end of the worker that asks, as one that runs out of memory on them.
   */
  readonly stopsOn = new Map<string, "error" | "end">();
  readonly #simulation: Simulation;
  readonly #archive: SimArchive;

  constructor(simulation: Simulation, archive: SimArchive) {
    this.#simulation = simulation;
    this.#archive = archive;
  }

  #stop(inputSha256: string): "error" | "end" | undefined {
    if (this.stopsOn.size === 0) return undefined;
    const text = textOf(this.#archive.peek(inputSha256));
    return [...this.stopsOn].find(([mark]) => text.includes(mark))?.[1];
  }

  runMapping(mapping: Mapping, inputSha256: string, signal?: AbortSignal): Promise<string> {
    if (this.#stop(inputSha256) === "end") {
      this.#simulation.count("workers ended by a document");
      this.#simulation.current.kill();
      return new Promise(() => {});
    }
    if (signal?.aborted === true) return Promise.reject(signal.reason);
    const answer = this.#simulation.call({
      to: "translator",
      what: "run",
      faults: ["crash", "crash-after", "lost-call", "lost-answer", "slow", "pause"],
      timeoutMs: 30_000,
      lost: () => new TypeError("fetch failed"),
      refusal: () => new Error("the translator answered 503: busy"),
      run: async () => {
        try {
          const input = this.#archive.peek(inputSha256);
          if (this.#stop(inputSha256) === "error") {
            throw this.#simulation.inject(new Error("the translator answered 500"));
          }
          const output = await evaluate(mapping, inputSha256, input);
          const sha256 = sha256Of(output);
          this.#archive.objects.set(sha256, output);
          return sha256;
        } catch (error) {
          if (!(error instanceof MappingError)) throw error;
          throw new MappingFailed(error.code, error.field, error.message);
        }
      },
    });
    if (signal === undefined) return answer;
    // The worker stops waiting; the translator, which does not know, goes on.
    return new Promise((resolve, reject) => {
      const stop = () => reject(signal.reason);
      signal.addEventListener("abort", stop, { once: true });
      answer.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
    });
  }
}
