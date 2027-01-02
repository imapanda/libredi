/*
 * Trusted Types (#673): the Content Security Policy of the console's server refuses a string where
 * the page could take it for HTML or a script (`innerHTML`, `script.src`...). React writes text and
 * the console no HTML, so nothing needs a policy but the address of a Web Worker, which is one of
 * those places: a file of the console itself, and nothing else. A browser that has no Trusted Types
 * ignores all of this, and keeps the rest of the policy.
 */

interface TrustedTypes {
  createPolicy(name: string, rules: { createScriptURL: (url: string) => string }): unknown;
}

/** The address of a script of this origin; any other is refused. */
export function ownScript(url: string, origin = globalThis.location.origin): string {
  if (new URL(url, origin).origin !== origin) {
    throw new TypeError("A script of another origin is refused.");
  }
  return url;
}

/** The policy the browser applies by itself to a string given as the address of a script. */
export function installTrustedTypes(
  factory = (globalThis as { trustedTypes?: TrustedTypes }).trustedTypes,
): void {
  factory?.createPolicy("default", { createScriptURL: (url) => ownScript(url) });
}
