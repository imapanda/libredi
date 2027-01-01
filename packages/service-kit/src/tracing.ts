import {
  currentContext,
  newSpanId,
  newTraceId,
  type RemoteParent,
  runWithContext,
  type TraceContext,
} from "./context.ts";
import { errorSummary } from "./error-info.ts";
import type { Registry } from "./metrics.ts";

/*
 * Spans, in the shape of OpenTelemetry (a name, a kind, attributes, a status, a parent) and
 * exported as OTLP over HTTP with a JSON body, which every OpenTelemetry collector, Jaeger and
 * Tempo accept. Only what the services need: no instrumentation of libraries, no SDK.
 */

export type SpanKind = "internal" | "server" | "client" | "producer" | "consumer";
export type AttributeValue = string | number | boolean;

/** A span that has ended, as the exporter gets it. */
export interface SpanData {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId: string | undefined;
  readonly name: string;
  readonly kind: SpanKind;
  /** Nanoseconds since the epoch. */
  readonly startNs: bigint;
  readonly endNs: bigint;
  readonly attributes: Readonly<Record<string, AttributeValue>>;
  readonly status: "unset" | "ok" | "error";
  readonly statusMessage: string | undefined;
}

export interface SpanExporter {
  export(spans: readonly SpanData[]): Promise<void>;
  shutdown?(): Promise<void>;
}

export interface Span {
  /** The context that work done for this span runs with, and that other services are given. */
  readonly context: TraceContext;
  setAttribute(key: string, value: AttributeValue): void;
  /**
   * Marks the span as failed. What the span says of the error is its kind, `RangeError` or
   * `MappingError TIMEOUT`, never its text or its stack, which can quote a file of a partner and
   * leave for the collector. A `message` the caller wrote, which is known to hold no data, is said
   * instead.
   */
  setError(error: unknown, message?: string): void;
  /** Ends the span. Ending it again does nothing. */
  end(): void;
}

export interface StartSpanOptions {
  readonly kind?: SpanKind;
  readonly attributes?: Readonly<Record<string, AttributeValue>>;
  /** The parent: a context, or what a `traceparent` header said. Default: the current context. */
  readonly parent?: TraceContext | RemoteParent;
  readonly messageId?: string;
  readonly correlationId?: string;
}

export interface TracerOptions {
  /** Without an exporter, spans give the work a context (and so ids in the logs) and are not kept. */
  readonly exporter?: SpanExporter;
  /** Share of new traces that are recorded, 0 to 1. A trace that a caller started keeps its flag. */
  readonly sampleRatio?: number;
  /** Spans waiting to be exported; beyond it the oldest are dropped. */
  readonly maxQueue?: number;
  /** Spans sent in one request. */
  readonly batchSize?: number;
  /** Longest wait before spans are sent, in milliseconds. */
  readonly delayMs?: number;
  readonly random?: () => number;
  readonly registry?: Registry;
}

class RecordedSpan implements Span {
  readonly context: TraceContext;
  private readonly data: {
    parentSpanId: string | undefined;
    name: string;
    kind: SpanKind;
    attributes: Record<string, AttributeValue>;
  };
  private readonly startNs: bigint;
  private readonly startedAt = process.hrtime.bigint();
  private status: SpanData["status"] = "unset";
  private statusMessage: string | undefined;
  private ended = false;
  private readonly onEnd: ((span: SpanData) => void) | undefined;

  constructor(
    context: TraceContext,
    parentSpanId: string | undefined,
    name: string,
    options: StartSpanOptions,
    onEnd: ((span: SpanData) => void) | undefined,
  ) {
    this.context = context;
    this.data = {
      parentSpanId,
      name,
      kind: options.kind ?? "internal",
      attributes: { ...options.attributes },
    };
    this.startNs = BigInt(Date.now()) * 1_000_000n;
    this.onEnd = onEnd;
  }

  setAttribute(key: string, value: AttributeValue): void {
    if (!this.ended) this.data.attributes[key] = value;
  }

  setError(error: unknown, message?: string): void {
    if (this.ended) return;
    this.status = "error";
    this.statusMessage = message ?? errorSummary(error);
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    this.onEnd?.({
      traceId: this.context.traceId,
      spanId: this.context.spanId,
      ...this.data,
      startNs: this.startNs,
      endNs: this.startNs + (process.hrtime.bigint() - this.startedAt),
      status: this.status,
      statusMessage: this.statusMessage,
    });
  }
}

/** The counters of the spans of a registry, registered the first time. */
export function registerTracingMetrics(registry: Registry) {
  return {
    exported: registry.counter(
      "tracing_spans_exported_total",
      "Spans sent to the trace collector.",
    ),
    dropped: registry.counter(
      "tracing_spans_dropped_total",
      "Spans lost: the queue was full, or the collector did not take them.",
    ),
  };
}

export class Tracer {
  /** What happened to the spans: kept for the tests and the metrics. */
  readonly stats = { exported: 0, dropped: 0, failures: 0 };
  private readonly exporter: SpanExporter | undefined;
  private readonly sampleRatio: number;
  private readonly maxQueue: number;
  private readonly batchSize: number;
  private readonly delayMs: number;
  private readonly random: () => number;
  private readonly queue: SpanData[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private chain: Promise<void> = Promise.resolve();
  private readonly exportedCounter: { inc(labels?: undefined, by?: number): void } | undefined;
  private readonly droppedCounter: { inc(labels?: undefined, by?: number): void } | undefined;

  constructor(options: TracerOptions = {}) {
    this.exporter = options.exporter;
    this.sampleRatio = options.sampleRatio ?? 1;
    this.maxQueue = options.maxQueue ?? 2048;
    this.batchSize = options.batchSize ?? 256;
    this.delayMs = options.delayMs ?? 2000;
    this.random = options.random ?? Math.random;
    const counters =
      options.registry === undefined ? undefined : registerTracingMetrics(options.registry);
    this.exportedCounter = counters?.exported;
    this.droppedCounter = counters?.dropped;
  }

  startSpan(name: string, options: StartSpanOptions = {}): Span {
    const parent = options.parent ?? currentContext();
    // A context carries the ids of its message; what a `traceparent` says does not.
    const inherited: Partial<TraceContext> | undefined = parent;
    const sampled = parent === undefined ? this.random() < this.sampleRatio : parent.sampled;
    const messageId = options.messageId ?? inherited?.messageId;
    const correlationId = options.correlationId ?? inherited?.correlationId;
    const context: TraceContext = {
      traceId: parent?.traceId ?? newTraceId(),
      spanId: newSpanId(),
      sampled,
      ...(messageId === undefined ? {} : { messageId }),
      ...(correlationId === undefined ? {} : { correlationId }),
    };
    const record = sampled && this.exporter !== undefined;
    return new RecordedSpan(
      context,
      parent?.spanId,
      name,
      options,
      record ? (span) => this.finished(span) : undefined,
    );
  }

  /**
   * Runs `fn` inside a new span: the span is the current one for `fn` and for what it starts, it
   * fails if `fn` throws (and the error goes on), and it ends when `fn` is done.
   */
  async withSpan<T>(
    name: string,
    options: StartSpanOptions,
    fn: (span: Span) => Promise<T> | T,
  ): Promise<T> {
    const span = this.startSpan(name, options);
    try {
      return await runWithContext(span.context, () => fn(span));
    } catch (error) {
      span.setError(error);
      throw error;
    } finally {
      span.end();
    }
  }

  private finished(span: SpanData): void {
    this.queue.push(span);
    if (this.queue.length > this.maxQueue) {
      const lost = this.queue.splice(0, this.queue.length - this.maxQueue).length;
      this.stats.dropped += lost;
      this.droppedCounter?.inc(undefined, lost);
    }
    if (this.queue.length >= this.batchSize) {
      void this.flush();
    } else if (this.timer === undefined) {
      this.timer = setTimeout(() => void this.flush(), this.delayMs);
      this.timer.unref();
    }
  }

  /** Sends the spans that are waiting. Never rejects: a collector that is down loses spans, not the service. */
  flush(): Promise<void> {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.chain = this.chain.then(async () => {
      while (this.queue.length > 0) {
        const batch = this.queue.splice(0, this.batchSize);
        try {
          await this.exporter?.export(batch);
          this.stats.exported += batch.length;
          this.exportedCounter?.inc(undefined, batch.length);
        } catch {
          this.stats.failures += 1;
          this.stats.dropped += batch.length;
          this.droppedCounter?.inc(undefined, batch.length);
        }
      }
    });
    return this.chain;
  }

  /** Sends what is waiting, and closes the exporter. */
  async shutdown(): Promise<void> {
    await this.flush();
    await this.exporter?.shutdown?.();
  }
}

/** The tracer that the services use unless they are given another: it keeps no span until configured. */
let current = new Tracer();
export const getTracer = (): Tracer => current;
export function setTracer(tracer: Tracer): void {
  current = tracer;
}
