/**
 * A random identifier for an Idempotency-Key. `crypto.randomUUID` exists only in secure contexts
 * (HTTPS, or localhost): the console served over plain HTTP at another host name (a LAN address, a
 * Compose service name) has none, and the page that called it failed to render. `getRandomValues`
 * is there in every context.
 */
export function randomId(): string {
  if (typeof globalThis.crypto.randomUUID === "function") return globalThis.crypto.randomUUID();
  return Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}
