/** Where a URL goes, without its path and its query, which are often its credential (#149). */
export function maskedUrl(url: string): string {
  try {
    return `${new URL(url).origin}/…`;
  } catch {
    return "…";
  }
}

const WEB_ADDRESS = /^\s*https?:/i;

/**
 * The settings of an endpoint as a caller who may not change them reads them: every web address in
 * them without its path and its query (#469), whatever its name and its depth. The rest holds no
 * secret: they are refused when they are saved (`checkSettings`).
 */
export function maskedSettings(
  settings: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const masked = (value: unknown): unknown => {
    if (typeof value === "string") return WEB_ADDRESS.test(value) ? maskedUrl(value) : value;
    if (Array.isArray(value)) return value.map(masked);
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, masked(item)]));
  };
  return masked(settings) as Record<string, unknown>;
}
