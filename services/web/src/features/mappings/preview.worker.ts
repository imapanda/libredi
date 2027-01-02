/// <reference lib="webworker" />
import { findingsOf } from "./lint.ts";
import { type PreviewAnswer, previewRequestOf, runInPlace } from "./preview.ts";

// The worker of the preview: runs one mapping on one input at a time, or reads it for mistakes, and
// answers with the id of the request.
// Only the page that created this dedicated worker can post to it; previewRequestOf still checks
// the origin and the shape of each message, and anything else is ignored without being evaluated.
self.addEventListener("message", (event: MessageEvent<unknown>) => {
  const request = previewRequestOf(event, self.location.origin);
  if (request === undefined) return;
  const { id, mapping } = request;
  const answer = (given: PreviewAnswer) => self.postMessage(given);
  if (request.type === "run") {
    void runInPlace(mapping, request.input).then((result) => answer({ id, result }));
  } else {
    // A lint that stops on an error of its own finds nothing: it is a help, not a check.
    void findingsOf(mapping).then(
      (findings) => answer({ id, findings }),
      () => answer({ id, findings: [] }),
    );
  }
});
