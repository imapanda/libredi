export const DEFAULT_PORT = 8080;

/**
 * Port the service listens on, from the PORT environment variable.
 * Every service listens on the same internal port: containers have their own
 * network namespace, and nothing is published on the host except the proxy.
 */
export function readPort(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env["PORT"];
  if (raw === undefined || raw === "") {
    return DEFAULT_PORT;
  }
  const port = /^\d{1,5}$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`PORT must be an integer between 1 and 65535, got "${raw}"`);
  }
  return port;
}

/**
 * A whole number from the environment: `fallback` when the variable is unset or empty (Compose
 * passes unset ones as empty). Anything else than a whole number from `least` to `most` throws, so
 * that a wrong setting stops the service as it starts instead of running it without a limit.
 */
export function readWholeNumber(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  range: { readonly least?: number; readonly most: number },
): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const least = range.least ?? 1;
  const value = /^(0|[1-9]\d{0,14})$/.test(raw) ? Number(raw) : Number.NaN;
  if (!(value >= least && value <= range.most)) {
    throw new Error(`${name} must be a whole number from ${least} to ${range.most}, got "${raw}"`);
  }
  return value;
}
