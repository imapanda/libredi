import { readFileSync, writeFileSync } from "node:fs";

/**
 * The whole memory of a worker process, as the kernel counts it. `--max-old-space-size` limits the
 * heap of V8 and nothing else: a long text made by a built-in function, the stack of a regular
 * expression or the nesting of a JSON document live outside the heap, and a process may take
 * gigabytes of them with an almost empty heap. Linux only, as the images are: elsewhere (a
 * developer's macOS) the limit on the heap is the only one.
 */

/** The resident memory of a process in bytes; undefined when it is gone or the system does not say. */
export function residentBytes(pid: number): number | undefined {
  let status: string;
  try {
    status = readFileSync(`/proc/${pid}/status`, "latin1");
  } catch {
    return undefined;
  }
  // In KiB whatever the size of a page, where statm counts pages. A process that is exiting has none.
  const kib = /^VmRSS:\s+(\d+) kB$/m.exec(status)?.[1];
  return kib === undefined ? undefined : Number(kib) * 1024;
}

/**
 * Names a process as the first one to stop when the container runs out of memory. Without it, the
 * kernel takes the largest, which can be the service with every other document it holds.
 */
export function stopFirst(pid: number): void {
  try {
    writeFileSync(`/proc/${pid}/oom_score_adj`, "1000");
  } catch {
    // Not Linux, or the process is gone already: nothing to protect it from, or nothing to name.
  }
}
