import { monitorEventLoopDelay } from "node:perf_hooks";

/*
 * Metrics in the Prometheus text exposition format (version 0.0.4). Counters, gauges and
 * histograms with labels, and nothing else: no dependency, a few hundred lines that can be read.
 */

export type Labels = Readonly<Record<string, string | number>>;

export const METRICS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

const METRIC_NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

/** A metric stops recording new label sets beyond this many: labels must never come from input. */
const MOST_SERIES = 1000;

export const DEFAULT_BUCKETS: readonly number[] = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
];

const escapeLabel = (value: string): string =>
  value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n");
const escapeHelp = (value: string): string =>
  value.replaceAll("\\", "\\\\").replaceAll("\n", "\\n");

function number(value: number): string {
  if (Number.isNaN(value)) return "NaN";
  if (value === Number.POSITIVE_INFINITY) return "+Inf";
  if (value === Number.NEGATIVE_INFINITY) return "-Inf";
  return String(value);
}

abstract class Metric {
  /** Label sets seen, by their serialized form. */
  protected readonly series = new Map<string, Labels>();
  /** Observations that were not recorded, because the metric had too many label sets. */
  dropped = 0;
  private most = MOST_SERIES;

  readonly name: string;
  readonly help: string;
  readonly labelNames: readonly string[];
  readonly type: "counter" | "gauge" | "histogram";

  constructor(
    name: string,
    help: string,
    labelNames: readonly string[],
    type: "counter" | "gauge" | "histogram",
  ) {
    this.name = name;
    this.help = help;
    this.labelNames = labelNames;
    this.type = type;
    if (!METRIC_NAME.test(name)) throw new Error(`"${name}" is not a valid metric name`);
    for (const label of labelNames) {
      if (!LABEL_NAME.test(label) || label.startsWith("__")) {
        throw new Error(`"${label}" is not a valid label name`);
      }
      if (type === "histogram" && label === "le") throw new Error('A histogram has no label "le"');
    }
  }

  /**
   * Sets how many label sets the metric keeps, for labels whose values the code declares and may be
   * more than {@link MOST_SERIES}.
   */
  atMost(series: number): this {
    this.most = series;
    return this;
  }

  /** The key of a label set, checked against the names the metric was declared with. */
  protected key(labels: Labels = {}): string | undefined {
    const given = Object.keys(labels);
    if (given.length !== this.labelNames.length || !this.labelNames.every((n) => n in labels)) {
      throw new Error(`${this.name} takes the labels ${this.labelNames.join(", ") || "(none)"}`);
    }
    const key = this.labelNames.map((name) => `${name}=${labels[name]}`).join("\u0000");
    if (!this.series.has(key)) {
      if (this.series.size >= this.most) {
        this.dropped += 1;
        return undefined;
      }
      this.series.set(key, labels);
    }
    return key;
  }

  protected labelText(labels: Labels, extra = ""): string {
    const parts = this.labelNames.map((name) => `${name}="${escapeLabel(String(labels[name]))}"`);
    if (extra !== "") parts.push(extra);
    return parts.length === 0 ? "" : `{${parts.join(",")}}`;
  }

  protected header(): string[] {
    return [`# HELP ${this.name} ${escapeHelp(this.help)}`, `# TYPE ${this.name} ${this.type}`];
  }

  abstract render(): string[];
}

export class Counter extends Metric {
  private readonly values = new Map<string, number>();
  private readonly collect: ((counter: Counter) => void) | undefined;

  /** `collect` is called when the metrics are read, for a total that something else keeps. */
  constructor(
    name: string,
    help: string,
    labelNames: readonly string[],
    collect?: (counter: Counter) => void,
  ) {
    super(name, help, labelNames, "counter");
    this.collect = collect;
  }

  /** Sets the total of a counter that something else keeps, such as the CPU time of the process. */
  setTotal(labels: Labels | undefined, total: number): void {
    const key = this.key(labels);
    if (key !== undefined && total >= (this.values.get(key) ?? 0)) this.values.set(key, total);
  }

  inc(labels?: Labels, by = 1): void {
    if (!(by >= 0)) throw new Error("A counter only goes up");
    const key = this.key(labels);
    if (key !== undefined) this.values.set(key, (this.values.get(key) ?? 0) + by);
  }

  render(): string[] {
    this.collect?.(this);
    return [
      ...this.header(),
      ...[...this.series].map(
        ([key, labels]) =>
          `${this.name}${this.labelText(labels)} ${number(this.values.get(key) ?? 0)}`,
      ),
    ];
  }
}

export class Gauge extends Metric {
  private readonly values = new Map<string, number>();
  private readonly collect: ((gauge: Gauge) => void) | undefined;

  /** `collect` is called when the metrics are read, to set the gauge from the state it describes. */
  constructor(
    name: string,
    help: string,
    labelNames: readonly string[],
    collect?: (gauge: Gauge) => void,
  ) {
    super(name, help, labelNames, "gauge");
    this.collect = collect;
  }

  set(labels: Labels | undefined, value: number): void {
    const key = this.key(labels);
    if (key !== undefined) this.values.set(key, value);
  }

  inc(labels?: Labels, by = 1): void {
    const key = this.key(labels);
    if (key !== undefined) this.values.set(key, (this.values.get(key) ?? 0) + by);
  }

  dec(labels?: Labels, by = 1): void {
    this.inc(labels, -by);
  }

  render(): string[] {
    this.collect?.(this);
    return [
      ...this.header(),
      ...[...this.series].map(
        ([key, labels]) =>
          `${this.name}${this.labelText(labels)} ${number(this.values.get(key) ?? 0)}`,
      ),
    ];
  }
}

interface Observations {
  /** Cumulative: how many observations were at most each bucket's bound. */
  counts: number[];
  sum: number;
  count: number;
}

export class Histogram extends Metric {
  private readonly values = new Map<string, Observations>();
  readonly buckets: readonly number[];

  constructor(
    name: string,
    help: string,
    labelNames: readonly string[],
    buckets: readonly number[] = DEFAULT_BUCKETS,
  ) {
    super(name, help, labelNames, "histogram");
    if (
      buckets.length === 0 ||
      buckets.some((b, i) => !Number.isFinite(b) || (i > 0 && b <= (buckets[i - 1] ?? 0)))
    ) {
      throw new Error("The buckets of a histogram are finite and strictly increasing");
    }
    this.buckets = buckets;
  }

  observe(labels: Labels | undefined, value: number): void {
    if (Number.isNaN(value)) return;
    const key = this.key(labels);
    if (key === undefined) return;
    let observed = this.values.get(key);
    if (observed === undefined) {
      observed = { counts: this.buckets.map(() => 0), sum: 0, count: 0 };
      this.values.set(key, observed);
    }
    this.buckets.forEach((bound, index) => {
      if (value <= bound) observed.counts[index] = (observed.counts[index] ?? 0) + 1;
    });
    observed.sum += value;
    observed.count += 1;
  }

  /** Starts a timer; the function it returns observes the seconds that have passed. */
  startTimer(labels?: Labels): () => number {
    const started = process.hrtime.bigint();
    return () => {
      const seconds = Number(process.hrtime.bigint() - started) / 1e9;
      this.observe(labels, seconds);
      return seconds;
    };
  }

  render(): string[] {
    const lines = this.header();
    for (const [key, labels] of this.series) {
      const observed = this.values.get(key);
      if (observed === undefined) continue;
      this.buckets.forEach((bound, index) => {
        lines.push(
          `${this.name}_bucket${this.labelText(labels, `le="${number(bound)}"`)} ${observed.counts[index]}`,
        );
      });
      lines.push(`${this.name}_bucket${this.labelText(labels, 'le="+Inf"')} ${observed.count}`);
      lines.push(`${this.name}_sum${this.labelText(labels)} ${number(observed.sum)}`);
      lines.push(`${this.name}_count${this.labelText(labels)} ${observed.count}`);
    }
    return lines;
  }
}

/** A metric as it is declared: what contracts/metrics/metrics.json says of it. */
export interface MetricDescription {
  readonly name: string;
  readonly type: "counter" | "gauge" | "histogram";
  readonly help: string;
  readonly labels: readonly string[];
}

const DROPPED: MetricDescription = {
  name: "libredi_metric_series_dropped_total",
  type: "counter",
  help: "Observations not recorded, by metric: it had too many label sets.",
  labels: ["metric"],
};

export class Registry {
  private readonly metrics = new Map<string, Counter | Gauge | Histogram>();

  /** Every metric the registry exports, as declared. */
  describe(): MetricDescription[] {
    return [
      ...[...this.metrics.values()].map(({ name, type, help, labelNames }) => ({
        name,
        type,
        help,
        labels: labelNames,
      })),
      DROPPED,
    ];
  }

  private register<T extends Counter | Gauge | Histogram>(metric: T): T {
    const existing = this.metrics.get(metric.name);
    if (existing === undefined) {
      this.metrics.set(metric.name, metric);
      return metric;
    }
    if (
      existing.type !== metric.type ||
      existing.labelNames.join() !== metric.labelNames.join() ||
      (existing instanceof Histogram &&
        metric instanceof Histogram &&
        existing.buckets.join() !== metric.buckets.join())
    ) {
      throw new Error(`${metric.name} is already registered, as something else`);
    }
    return existing as T;
  }

  /** The counter of that name, created the first time. */
  counter(
    name: string,
    help: string,
    labelNames: readonly string[] = [],
    collect?: (counter: Counter) => void,
  ): Counter {
    return this.register(new Counter(name, help, labelNames, collect));
  }

  gauge(
    name: string,
    help: string,
    labelNames: readonly string[] = [],
    collect?: (gauge: Gauge) => void,
  ): Gauge {
    return this.register(new Gauge(name, help, labelNames, collect));
  }

  histogram(
    name: string,
    help: string,
    labelNames: readonly string[] = [],
    buckets?: readonly number[],
  ): Histogram {
    return this.register(new Histogram(name, help, labelNames, buckets));
  }

  /** Every metric, in the Prometheus text format. */
  render(): string {
    const metrics = [...this.metrics.values()];
    const lines = metrics.flatMap((metric) => metric.render());
    const dropped = metrics.filter((metric) => metric.dropped > 0);
    if (dropped.length > 0) {
      lines.push(`# HELP ${DROPPED.name} ${DROPPED.help}`, `# TYPE ${DROPPED.name} counter`);
      for (const metric of dropped) {
        lines.push(`${DROPPED.name}{metric="${metric.name}"} ${metric.dropped}`);
      }
    }
    return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
  }
}

/** The registry that a service uses unless it is given another. */
export const defaultRegistry = new Registry();

/**
 * Adds what every service tells about its process: memory, uptime and how late its event loop runs.
 * Safe to call twice for the same registry.
 */
const withProcessMetrics = new WeakSet<Registry>();

export function registerProcessMetrics(registry: Registry = defaultRegistry): void {
  if (withProcessMetrics.has(registry)) return;
  withProcessMetrics.add(registry);
  const delay = monitorEventLoopDelay({ resolution: 20 });
  delay.enable();
  registry.gauge("process_resident_memory_bytes", "Resident memory of the process.", [], (gauge) =>
    gauge.set(undefined, process.memoryUsage.rss()),
  );
  registry.gauge("nodejs_heap_used_bytes", "Heap in use of the process.", [], (gauge) =>
    gauge.set(undefined, process.memoryUsage().heapUsed),
  );
  registry.gauge("process_uptime_seconds", "Seconds since the process started.", [], (gauge) =>
    gauge.set(undefined, process.uptime()),
  );
  registry.counter(
    "process_cpu_seconds_total",
    "CPU time of the process, user and system, in seconds.",
    [],
    (counter) => {
      const { user, system } = process.cpuUsage();
      counter.setTotal(undefined, (user + system) / 1e6);
    },
  );
  registry.gauge(
    "nodejs_eventloop_lag_seconds",
    "99th percentile of the lag of the event loop since the previous reading of the metrics: each reading starts a new window, so only one scraper should read them.",
    [],
    (gauge) => {
      gauge.set(undefined, delay.percentile(99) / 1e9);
      delay.reset();
    },
  );
}
