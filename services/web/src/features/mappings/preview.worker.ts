/// <reference lib="webworker" />
import { type PreviewAnswer, type PreviewRequest, runInPlace } from "./preview.ts";

// The worker of the preview: runs one mapping on one input at a time, and answers with its id.
self.addEventListener("message", (event: MessageEvent<PreviewRequest>) => {
  const { id, mapping, input } = event.data;
  void runInPlace(mapping, input).then((result) => {
    self.postMessage({ id, result } satisfies PreviewAnswer);
  });
});
