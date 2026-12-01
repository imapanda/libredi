/// <reference lib="webworker" />
import { checkInPlace } from "./check-in-place.ts";

// The worker of the check: one file, one answer; the page ends the worker after it.
self.addEventListener("message", (event: MessageEvent<Uint8Array>) => {
  self.postMessage(checkInPlace(event.data));
});
