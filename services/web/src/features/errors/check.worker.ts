/// <reference lib="webworker" />
import { checkRequestOf } from "./check.ts";
import { checkInPlace } from "./check-in-place.ts";

// The worker of the check: one file, one answer; the page ends the worker after it. Only the page
// that created this dedicated worker can post to it; checkRequestOf still checks the origin and
// that the message is bytes, and anything else is ignored without being checked.
self.addEventListener("message", (event: MessageEvent<unknown>) => {
  const bytes = checkRequestOf(event, self.location.origin);
  if (bytes === undefined) return;
  self.postMessage(checkInPlace(bytes));
});
