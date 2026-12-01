/// <reference lib="webworker" />
import { type PreviewAnswer, previewRequestOf, runInPlace } from "./preview.ts";

// The worker of the preview: runs one mapping on one input at a time, and answers with its id.
// Only the page that created this dedicated worker can post to it; previewRequestOf still checks
// the origin and the shape of each message, and anything else is ignored without being evaluated.
self.addEventListener("message", (event: MessageEvent<unknown>) => {
  const request = previewRequestOf(event, self.location.origin);
  if (request === undefined) return;
  const { id, mapping, input } = request;
  void runInPlace(mapping, input).then((result) => {
    self.postMessage({ id, result } satisfies PreviewAnswer);
  });
});
