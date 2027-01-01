import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Most bytes of large received files that the jobs of a replica have in hand at the same time,
 * together; a larger file is taken alone. With `LIBREDI_WORKER_CONCURRENCY` jobs at once (4), as
 * many files of the largest size a partner may send (50 MiB) would otherwise be read, checked and
 * written at once, in the 512 MiB of the container.
 */
export const ROOM_BYTES = 64 * 1024 * 1024;

/** A file smaller than this is not counted, and never waits: a few of them change nothing. */
export const COUNTED_FROM_BYTES = 1024 * 1024;

/** The room that jobs running at once share for the large files they read. */
export interface Room {
  /** Runs a job; what it took is free again when it ends. */
  run<T>(job: () => Promise<T>): Promise<T>;
  /**
   * Takes room for a file of `bytes`, in the job that calls it, and waits for its turn while the
   * others leave too little. Files are served in the order they came, so that a large one is never
   * passed for ever. Nothing more is taken for a job that has the room already: the steps of a
   * message that run in one job are about the same file.
   */
  take(bytes: number): Promise<void>;
}

export function createRoom(capacity = ROOM_BYTES, countedFrom = COUNTED_FROM_BYTES): Room {
  const jobs = new AsyncLocalStorage<{ held: number }>();
  const waiting: { readonly bytes: number; readonly enter: () => void }[] = [];
  let free = capacity;

  const serve = (): void => {
    for (let next = waiting[0]; next !== undefined && next.bytes <= free; next = waiting[0]) {
      waiting.shift();
      free -= next.bytes;
      next.enter();
    }
  };
  const giveBack = (job: { held: number }): void => {
    free += job.held;
    job.held = 0;
    serve();
  };

  return {
    run: (work) => {
      const job = { held: 0 };
      return jobs.run(job, async () => {
        try {
          return await work();
        } finally {
          giveBack(job);
        }
      });
    },
    take: async (size) => {
      const job = jobs.getStore();
      const bytes = Math.min(size, capacity);
      if (job === undefined || size < countedFrom || bytes <= job.held) return;
      // A job that waits holds nothing: two that each held a part could wait for each other.
      giveBack(job);
      await new Promise<void>((enter) => {
        waiting.push({ bytes, enter });
        serve();
      });
      job.held = bytes;
    },
  };
}
