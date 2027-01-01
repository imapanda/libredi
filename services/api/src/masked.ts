/** Where a URL goes, without its path and its query, which are often its credential (#149). */
export function maskedUrl(url: string): string {
  try {
    const { protocol, host } = new URL(url);
    return `${protocol}//${host}/…`;
  } catch {
    return "…";
  }
}

/** An address of any scheme, `https:` also without its slashes, as a URL is read. */
const ADDRESS = /^\s*(?:https?:|[a-z][a-z0-9+.-]*:\/\/)/i;

/**
 * The settings of an endpoint as a caller who may not change them reads them: every address in them
 * without its user, its path and its query (#469), whatever its name and its depth. The rest holds no
 * secret: they are refused when they are saved (`checkSettings`).
 */
export function maskedSettings(
  settings: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const masked = (value: unknown): unknown => {
    if (typeof value === "string") return ADDRESS.test(value) ? maskedUrl(value) : value;
    if (Array.isArray(value)) return value.map(masked);
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, masked(item)]));
  };
  return masked(settings) as Record<string, unknown>;
}
