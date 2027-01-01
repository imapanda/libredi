/** Resolves when the dependency is available, rejects with the reason otherwise. */
export type ReadinessCheck = (signal: AbortSignal) => Promise<void>;

export type CheckResults = Record<string, "ok" | "failed">;

const CHECK_TIMEOUT_MS = 2_000;

/** Runs every check in parallel, each within the time limit, and reports failures to `onFailure`. */
export async function runChecks(
  checks: Readonly<Record<string, ReadinessCheck>>,
  onFailure: (name: string, error: unknown) => void,
  timeoutMs = CHECK_TIMEOUT_MS,
): Promise<CheckResults> {
  const entries = await Promise.all(
    Object.entries(checks).map(async ([name, check]) => {
      const signal = AbortSignal.timeout(timeoutMs);
      try {
        await Promise.race([
          check(signal),
          new Promise<never>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
        ]);
        return [name, "ok"] as const;
      } catch (error) {
        onFailure(name, error);
        return [name, "failed"] as const;
      }
    }),
  );
  return Object.fromEntries(entries);
}
