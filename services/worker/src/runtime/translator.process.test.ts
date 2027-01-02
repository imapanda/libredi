import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { Mapping } from "@libredi/mapping";
import { PermanentError } from "@libredi/queue";
import { type BundledService, hasProcessList, startBundle } from "@libredi/translator/bundled";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MappingFailed } from "../pipeline/ports.ts";
import { HttpTranslator } from "./translator.ts";

/*
 * What the worker sees of a translator that stops or dies while it has its documents: the service as
 * the image runs it, and the client of the worker. A document it does not get back must be one it
 * may send again, and sending it again must give the same file.
 */

const services: BundledService[] = [];
afterEach(() => {
  for (const service of services.splice(0)) service.clean();
});
async function start(env: Record<string, string> = {}): Promise<BundledService> {
  const service = await startBundle({ TRANSLATOR_POOL_SIZE: "1", ...env });
  services.push(service);
  return service;
}

const mapping = { fields: { n: { expression: "order" } } } as unknown as Mapping;
const input = new TextEncoder().encode('{"order":"A-1"}');

/** Every file of an archive, those being written included. */
const files = (folder: string) =>
  readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map(({ name }) => name);

/**
 * Holds the worker process of a translator, which then has its documents for as long as the test
 * wants, and gives the function that lets it go. A first document starts it.
 */
async function hold(service: BundledService, sha256: string): Promise<() => void> {
  await new HttpTranslator(service.base).runMapping(mapping, sha256);
  const [worker] = service.workers();
  if (worker === undefined) throw new Error("the translator has no worker");
  process.kill(worker.pid, "SIGSTOP");
  return () => process.kill(worker.pid, "SIGCONT");
}
const other = new TextEncoder().encode('{"order":"A-2"}');

const mayBeSentAgain = (error: unknown) => {
  expect(error).toBeInstanceOf(Error);
  expect(error).not.toBeInstanceOf(PermanentError);
  expect(error).not.toBeInstanceOf(MappingFailed);
};

describe.runIf(hasProcessList)("a translator that goes away", { timeout: 60_000 }, () => {
  it("killed in the middle of a document, leaves no half file, and the next one answers the same", async () => {
    const first = await start();
    const archive = join(first.folder, "archive");
    const before = await first.archive.put(other);
    const release = await hold(first, before.sha256);
    const { sha256 } = await first.archive.put(input);
    const kept = files(archive);
    const [worker] = first.workers();
    const lost = new HttpTranslator(first.base)
      .runMapping(mapping, sha256)
      .catch((e: unknown) => e);
    await vi.waitFor(
      async () => expect(await first.metric('libredi_translator_workers{state="busy"}')).toBe(1),
      { timeout: 10_000 },
    );
    first.child.kill("SIGKILL");
    mayBeSentAgain(await lost);
    expect(files(archive)).toEqual(kept);

    const second = await start({ ARCHIVE_DIR: archive });
    const output = await new HttpTranslator(second.base).runMapping(mapping, sha256);
    expect(new TextDecoder().decode(await first.archive.get(output))).toBe('{"n":"A-1"}');
    // And again, as a worker that did not hear the answer does.
    expect(await new HttpTranslator(second.base).runMapping(mapping, sha256)).toBe(output);
    expect(files(archive)).toHaveLength(kept.length + 1);

    // The process that had the document ends, and writes nothing.
    release();
    await vi.waitFor(() => expect(() => process.kill(worker?.pid ?? 0, 0)).toThrow(), {
      timeout: 20_000,
      interval: 100,
    });
    expect(files(archive)).toHaveLength(kept.length + 1);
  });

  it("stopped, answers the documents it has, gives the others back at once, and exits with 0", async () => {
    // A wait longer than the test: those that wait come back because the service stops.
    const service = await start({
      TRANSLATOR_MAX_WAIT_MS: "25000",
    });
    const { sha256 } = await service.archive.put(input);
    const release = await hold(service, sha256);
    // One worker and two places: two documents have one, and six wait.
    const answers = Array.from({ length: 8 }, () =>
      new HttpTranslator(service.base).runMapping(mapping, sha256).catch((e: unknown) => e),
    );
    await vi.waitFor(
      async () => expect(await service.metric("libredi_translator_documents_waiting")).toBe(6),
      { timeout: 10_000 },
    );
    const stopped = performance.now();
    service.child.kill("SIGTERM");
    let back = 0;
    await new Promise<void>((resolve) => {
      for (const answer of answers) {
        void answer.then((result) => {
          if (typeof result === "string") return;
          back += 1;
          if (back === 6) resolve();
        });
      }
    });
    expect(performance.now() - stopped).toBeLessThan(5_000);
    release();
    const results = await Promise.all(answers);
    const refused = results.filter((result) => typeof result !== "string");
    expect(refused).toHaveLength(6);
    for (const error of refused) mayBeSentAgain(error);
    expect(await service.exit).toEqual({ code: 0, signal: null });
    // Under the 20 s Compose gives, and not by the 8 s after which connections are cut.
    expect(performance.now() - stopped).toBeLessThan(8_000);
  });
});
