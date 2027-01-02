import { ApiError } from "@libredi/api-client";

/** Between two tries of a call that the api asked to make later. Its limits are per minute. */
const PAUSE_MS = 10_000;
/** Tries of one call: two minutes of them, longer than any limit lasts. */
const TRIES = 12;

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * The call, made again when the api answers 429: a command that reads a whole instance, one version
 * at a time, goes at the pace of the api rather than stop with nothing read.
 */
export function patient<Args extends unknown[], T>(
  call: (...args: Args) => Promise<T>,
  wait: (ms: number) => Promise<void> = pause,
): (...args: Args) => Promise<T> {
  return async (...args) => {
    for (let tries = 1; ; tries++) {
      try {
        return await call(...args);
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 429 || tries === TRIES) throw error;
      }
      await wait(PAUSE_MS);
    }
  };
}
