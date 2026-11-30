import { createHmac, timingSafeEqual } from "node:crypto";
import type { AlertEvent } from "./event.ts";

export interface WebhookOptions {
  /** Default: the global `fetch`. */
  readonly fetch?: typeof fetch;
  /** How long to wait for the receiver, in milliseconds. Default 10 000. */
  readonly timeoutMs?: number;
  /** Default: now. */
  readonly now?: () => Date;
}

/** The value of `Libredi-Signature`: `t=<unix seconds>,v1=<HMAC-SHA256 of "<t>.<body>", hex>`. */
export function signature(secret: string, body: string, at: Date): string {
  const t = Math.floor(at.getTime() / 1000);
  const v1 = createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
  return `t=${t},v1=${v1}`;
}

/**
 * Checks a `Libredi-Signature` header, as a receiver does: the HMAC must match and its time be at
 * most `toleranceSeconds` from `now`, so a request recorded by someone else cannot be replayed
 * later. For receivers written in TypeScript and for the tests.
 */
export function verifySignature(
  secret: string,
  body: string,
  header: string,
  now: Date,
  toleranceSeconds = 300,
): boolean {
  const match = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(header);
  if (match === null) return false;
  const t = Number(match[1]);
  if (Math.abs(now.getTime() / 1000 - t) > toleranceSeconds) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${body}`).digest();
  return timingSafeEqual(expected, Buffer.from(match[2] as string, "hex"));
}

/** A webhook receiver did not take the event; the alert is tried again later. */
export class DeliveryError extends Error {
  override readonly name = "DeliveryError";
}

/**
 * Posts an event as JSON. Succeeds on a 2xx answer; anything else, a redirect, a timeout or a
 * network failure is a {@link DeliveryError}. Redirects are not followed: the URL is the one
 * an administrator set, not one a receiver chooses.
 */
export async function postWebhook(
  channel: { readonly url: string; readonly secret: string },
  event: AlertEvent,
  options: WebhookOptions = {},
): Promise<void> {
  const body = JSON.stringify(event);
  const at = options.now?.() ?? new Date();
  let answer: Response;
  try {
    answer = await (options.fetch ?? fetch)(channel.url, {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/json",
        "user-agent": "Libredi-Alerts/1",
        "libredi-event-id": event.id,
        "libredi-signature": signature(channel.secret, body, at),
      },
      body,
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
    });
  } catch (error) {
    throw new DeliveryError(`The webhook could not be reached: ${(error as Error).message}`, {
      cause: error,
    });
  }
  // The body is not used: read it so that the connection can be reused.
  await answer.body?.cancel();
  if (answer.status < 200 || answer.status >= 300) {
    throw new DeliveryError(`The webhook answered ${answer.status}`);
  }
}
