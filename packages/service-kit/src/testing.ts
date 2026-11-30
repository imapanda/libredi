import type { SpanData, SpanExporter } from "./tracing.ts";

/** Helpers of the tests: spans kept in memory, and an exporter that can be told to fail. */
export interface MemoryExporter extends SpanExporter {
  readonly spans: SpanData[];
  readonly batches: number[];
  fail: boolean;
}

export function memoryExporter(): MemoryExporter {
  const exporter: MemoryExporter = {
    spans: [],
    batches: [],
    fail: false,
    async export(spans) {
      if (exporter.fail) throw new Error("the collector is down");
      exporter.batches.push(spans.length);
      exporter.spans.push(...spans);
    },
  };
  return exporter;
}
