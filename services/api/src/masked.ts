import {
  isSecretReference,
  namesASecret,
  opensALogin,
  saysWhoLogsIn,
} from "./configuration/service.ts";

/** Where a URL goes, without its path and its query, which are often its credential (#149). */
export function maskedUrl(url: string): string {
  try {
    const { protocol, host } = new URL(url);
    return `${protocol}//${host}/…`;
  } catch {
    return "…";
  }
}

/** An address of any scheme or of none (`//host/…`), `https:` also without its slashes, as a URL is read. */
const ADDRESS = /^\s*(?:https?:|(?:[a-z][a-z0-9+.-]*:)?\/\/)/i;

/**
 * The settings of an endpoint as a caller who may not change them reads them, whatever the depth:
 * every address without its user, its path and its query (#469), and nothing of a value that is
 * refused today for its name (`checkSettings`): one saved before the rule may hold a secret.
 */
export function maskedSettings(
  settings: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  /** What is not the name of a secret elsewhere, nor a yes or no, is the secret. */
  const hidden = (value: unknown): unknown =>
    value === null || typeof value === "boolean" || isSecretReference(value) ? value : "…";
  const masked = (value: unknown): unknown => {
    if (typeof value === "string") return ADDRESS.test(value) ? maskedUrl(value) : value;
    if (Array.isArray(value)) return value.map(masked);
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => {
        if (opensALogin(name, item)) {
          const parts = Object.entries(item);
          return [
            name,
            Object.fromEntries(
              parts.map(([part, said]) => [
                part,
                saysWhoLogsIn(part) ? masked(said) : hidden(said),
              ]),
            ),
          ];
        }
        return [name, namesASecret(name) ? hidden(item) : masked(item)];
      }),
    );
  };
  return masked(settings) as Record<string, unknown>;
}
