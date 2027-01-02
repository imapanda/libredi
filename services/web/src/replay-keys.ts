import { randomId } from "./random-id.ts";

/*
 * The idempotency key of a replay, from the click to the answer of the api (#686). While the outcome
 * of an order is not known, because its answer was lost, the same order keeps its key, so that
 * asking again makes no second replay: also after a look at another list, at the message or at
 * another page, which is what one does to know. A key is forgotten once the outcome is known, at the
 * sign-out, and with the tab.
 */

const unsettled = new Map<string, string>();

/** The key of this order: the one it was sent with, if nobody knows what became of it. */
export function keyOf(order: string): string {
  const key = unsettled.get(order) ?? `replay-${randomId()}`;
  unsettled.set(order, key);
  return key;
}

/** The orders of one person are not those of the next one who signs in. */
export function forgetOrders(): void {
  unsettled.clear();
}

/** The api said what became of this order: the same one again is another replay. */
export function settled(order: string): void {
  unsettled.delete(order);
}
