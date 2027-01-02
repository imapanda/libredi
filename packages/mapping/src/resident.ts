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

/** Clock ticks a second in /proc/<pid>/stat: 100 on every processor Linux runs Node.js on. */
const TICKS_PER_SECOND = 100;

/**
 * The time of a processor a process has used, in milliseconds, to 10 ms; undefined when it is gone or
 * the system does not say.
 */
export function processorMs(pid: number): number | undefined {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "latin1");
  } catch {
    return undefined;
  }
  // After the name of the program, which is in brackets and may hold anything: utime and stime are
  // the 14th and 15th fields, so the 12th and 13th of those.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const ticks = Number(fields[11]) + Number(fields[12]);
  return Number.isFinite(ticks) ? (ticks * 1000) / TICKS_PER_SECOND : undefined;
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
