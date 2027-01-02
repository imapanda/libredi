import { errorDetails, errorFields, type Logger } from "./log.ts";

/** What a service waits for as it starts, and for how long. */
export interface WaitForOptions {
  /** What is waited for, as the log names it: `database`, `translator`. */
  readonly what: string;
  readonly logger: Pick<Logger, "info" | "warn" | "debug">;
  /** Whether an error may pass by itself. Any other ends the wait at once, and is thrown. */
  readonly mayPass: (error: unknown) => boolean;
  /** The service stops: the wait ends with the reason of the signal. */
  readonly signal?: AbortSignal | undefined;
  /** Longest wait, in milliseconds; then the last error is thrown. Default 5 minutes. */
  readonly giveUpAfterMs?: number;
  /** For the tests. */
  readonly random?: () => number;
  readonly now?: () => number;
}

const FIRST_WAIT_MS = 250;
const LONGEST_WAIT_MS = 10_000;
/** How often a wait that goes on is said again. */
const SAY_AGAIN_MS = 30_000;

/** Resolves after `ms`, or as soon as the signal is aborted. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    if (signal?.aborted === true) done();
    else signal?.addEventListener("abort", done);
  });
}

/**
 * Waits for a dependency as a service starts, instead of stopping and being started again until the
 * dependency is there: each start reads the configuration, loads the registries and opens
 * connections, and the log of a restart loop hides its reason. It tries again later and later, 10
 * seconds apart at most, and at random, so that the replicas that start together do not ask
 * together. It gives up after a while: what is down for that long is said by the orchestrator, which
 * sees the service stop.
 */
export async function waitFor<T>(attempt: () => Promise<T>, options: WaitForOptions): Promise<T> {
  const { what, logger, signal } = options;
  const now = options.now ?? (() => performance.now());
  const random = options.random ?? Math.random;
  const started = now();
  const giveUpAt = started + (options.giveUpAfterMs ?? 5 * 60_000);
  let said = Number.NEGATIVE_INFINITY;
  for (let tries = 1; ; tries++) {
    signal?.throwIfAborted();
    try {
      const result = await attempt();
      if (tries > 1) {
        logger.info(`the ${what} answers: the start goes on`, {
          dependency: what,
          tries,
          waitedMs: Math.round(now() - started),
        });
      }
      return result;
    } catch (error) {
      if (!options.mayPass(error)) throw error;
      const waitMs = Math.min(LONGEST_WAIT_MS, FIRST_WAIT_MS * 2 ** Math.min(tries - 1, 16));
      // Half of it at least: a wait of nothing is no wait.
      const jittered = Math.round(waitMs / 2 + (random() * waitMs) / 2);
      if (now() + jittered > giveUpAt) throw error;
      if (now() - said >= SAY_AGAIN_MS) {
        said = now();
        logger.warn(`waiting for the ${what} to start`, {
          dependency: what,
          tries,
          waitedMs: Math.round(now() - started),
          ...errorFields(error),
        });
        logger.debug(`waiting for the ${what} to start`, errorDetails(error));
      }
      await pause(jittered, signal);
    }
  }
}
