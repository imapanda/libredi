import { describe, expect, it } from "vitest";
import { Registry, registerProcessMetrics } from "./metrics.ts";

describe("Registry.render", () => {
  it("writes counters, gauges and histograms in the Prometheus text format", () => {
    const registry = new Registry();
    const requests = registry.counter("app_requests_total", "Requests.", ["method", "code"]);
    requests.inc({ method: "GET", code: 200 });
    requests.inc({ method: "GET", code: 200 }, 2);
    requests.inc({ method: "POST", code: 500 });
    const depth = registry.gauge("app_queue_depth", "Messages waiting.", ["queue"]);
    depth.set({ queue: "parse" }, 7);
    depth.inc({ queue: "parse" });
    depth.dec({ queue: "parse" }, 3);
    const latency = registry.histogram("app_latency_seconds", "Latency.", ["route"], [0.1, 1]);
    latency.observe({ route: "/x" }, 0.05);
    latency.observe({ route: "/x" }, 0.5);
    latency.observe({ route: "/x" }, 5);
    expect(registry.render()).toBe(`# HELP app_requests_total Requests.
# TYPE app_requests_total counter
app_requests_total{method="GET",code="200"} 3
app_requests_total{method="POST",code="500"} 1
# HELP app_queue_depth Messages waiting.
# TYPE app_queue_depth gauge
app_queue_depth{queue="parse"} 5
# HELP app_latency_seconds Latency.
# TYPE app_latency_seconds histogram
app_latency_seconds_bucket{route="/x",le="0.1"} 1
app_latency_seconds_bucket{route="/x",le="1"} 2
app_latency_seconds_bucket{route="/x",le="+Inf"} 3
app_latency_seconds_sum{route="/x"} 5.55
app_latency_seconds_count{route="/x"} 3
`);
  });

  it("writes a metric without labels bare, and nothing for an empty registry", () => {
    const registry = new Registry();
    expect(registry.render()).toBe("");
    registry.counter("plain_total", "No labels.").inc();
    expect(registry.render()).toContain("plain_total 1\n");
  });

  it("escapes the label values and the help text", () => {
    const registry = new Registry();
    registry.counter("odd_total", "Back\\slash and\nbreak.", ["v"]).inc({ v: 'a"b\\c\nd' });
    expect(registry.render()).toBe(
      '# HELP odd_total Back\\\\slash and\\nbreak.\n# TYPE odd_total counter\nodd_total{v="a\\"b\\\\c\\nd"} 1\n',
    );
  });

  it("puts the buckets in order and counts every observation in each bucket it fits", () => {
    const registry = new Registry();
    const histogram = registry.histogram("h_seconds", "H.", [], [1, 2, 3]);
    for (const value of [0.5, 1, 1.5, 2, 3, 3.5]) histogram.observe(undefined, value);
    const text = registry.render();
    expect(text).toContain('h_seconds_bucket{le="1"} 2\n');
    expect(text).toContain('h_seconds_bucket{le="2"} 4\n');
    expect(text).toContain('h_seconds_bucket{le="3"} 5\n');
    expect(text).toContain('h_seconds_bucket{le="+Inf"} 6\n');
    expect(text).toContain("h_seconds_count 6\n");
  });

  it("times with a histogram", () => {
    const registry = new Registry();
    const histogram = registry.histogram("t_seconds", "T.", ["op"]);
    const seconds = histogram.startTimer({ op: "x" })();
    expect(seconds).toBeGreaterThanOrEqual(0);
    expect(registry.render()).toContain('t_seconds_count{op="x"} 1\n');
  });

  it("reads a gauge from the state it describes when the metrics are read", () => {
    const registry = new Registry();
    let waiting = 3;
    registry.gauge("live_depth", "Live.", [], (gauge) => gauge.set(undefined, waiting));
    expect(registry.render()).toContain("live_depth 3\n");
    waiting = 9;
    expect(registry.render()).toContain("live_depth 9\n");
  });
});

describe("a counter that something else keeps", () => {
  it("is set from the total when the metrics are read, and never goes back", () => {
    const registry = new Registry();
    let total = 5;
    const counter = registry.counter("kept_total", "Kept.", [], (c) =>
      c.setTotal(undefined, total),
    );
    expect(registry.render()).toContain("kept_total 5\n");
    total = 9;
    expect(registry.render()).toContain("kept_total 9\n");
    total = 3;
    expect(registry.render()).toContain("kept_total 9\n");
    expect(counter.type).toBe("counter");
  });
});

describe("what a metric refuses", () => {
  const registry = new Registry();

  it("a name or a label that Prometheus would not read", () => {
    expect(() => registry.counter("1bad", "x")).toThrow(/not a valid metric name/);
    expect(() => registry.counter("bad-name", "x")).toThrow(/not a valid metric name/);
    expect(() => registry.counter("ok_total", "x", ["bad-label"])).toThrow(
      /not a valid label name/,
    );
    expect(() => registry.counter("ok2_total", "x", ["__reserved"])).toThrow(
      /not a valid label name/,
    );
    expect(() => registry.histogram("h2_seconds", "x", ["le"])).toThrow(/no label "le"/);
  });

  it("labels that are not the ones it was declared with", () => {
    const counter = registry.counter("strict_total", "x", ["a"]);
    expect(() => counter.inc()).toThrow(/takes the labels a/);
    expect(() => counter.inc({ b: "x" })).toThrow(/takes the labels a/);
    expect(() => counter.inc({ a: "x", b: "y" })).toThrow(/takes the labels a/);
  });

  it("a counter that goes down", () => {
    expect(() => registry.counter("up_total", "x").inc(undefined, -1)).toThrow(/only goes up/);
    expect(() => registry.counter("up2_total", "x").inc(undefined, Number.NaN)).toThrow(
      /only goes up/,
    );
  });

  it("buckets that are not finite and increasing", () => {
    expect(() => registry.histogram("b1_seconds", "x", [], [])).toThrow(/strictly increasing/);
    expect(() => registry.histogram("b2_seconds", "x", [], [1, 1])).toThrow(/strictly increasing/);
    expect(() => registry.histogram("b3_seconds", "x", [], [2, 1])).toThrow(/strictly increasing/);
    expect(() => registry.histogram("b4_seconds", "x", [], [1, Number.POSITIVE_INFINITY])).toThrow(
      /finite/,
    );
  });

  it("being registered again as something else, but gives back the same one when it is the same", () => {
    const first = registry.counter("same_total", "x", ["a"]);
    expect(registry.counter("same_total", "x", ["a"])).toBe(first);
    expect(() => registry.gauge("same_total", "x", ["a"])).toThrow(/already registered/);
    expect(() => registry.counter("same_total", "x", ["b"])).toThrow(/already registered/);
    const histogram = registry.histogram("same_seconds", "x", [], [1, 2]);
    expect(registry.histogram("same_seconds", "x", [], [1, 2])).toBe(histogram);
    expect(() => registry.histogram("same_seconds", "x", [], [1, 3])).toThrow(/already registered/);
  });

  it("ignores a NaN observation", () => {
    const histogram = registry.histogram("nan_seconds", "x");
    histogram.observe(undefined, Number.NaN);
    expect(registry.render()).not.toContain("nan_seconds_count");
  });
});

describe("label sets", () => {
  it("are capped, so that a label made of input cannot fill the memory", () => {
    const registry = new Registry();
    const counter = registry.counter("capped_total", "x", ["id"]);
    for (let i = 0; i < 1500; i += 1) counter.inc({ id: i });
    expect(counter.render().length).toBe(2 + 1000);
    expect(counter.dropped).toBe(500);
    // A set that is already there still counts.
    counter.inc({ id: 0 });
    expect(counter.render()[2]).toBe('capped_total{id="0"} 2');
  });
});

describe("registerProcessMetrics", () => {
  it("adds memory, uptime and the delay of the event loop, once", () => {
    const registry = new Registry();
    registerProcessMetrics(registry);
    registerProcessMetrics(registry);
    const text = registry.render();
    expect(text).toMatch(/process_resident_memory_bytes \d+/);
    expect(text).toMatch(/nodejs_heap_used_bytes \d+/);
    expect(text).toMatch(/process_uptime_seconds [\d.]+/);
    expect(text).toMatch(/nodejs_eventloop_lag_seconds [\d.e-]+/);
    expect(text).toMatch(
      /# TYPE process_cpu_seconds_total counter\nprocess_cpu_seconds_total [\d.]+/,
    );
    expect(text.match(/# TYPE process_uptime_seconds/g)).toHaveLength(1);
  });
});

describe("what a registry says of itself", () => {
  it("describes its metrics as declared, and counts what it did not record", () => {
    const registry = new Registry();
    registry.gauge("app_depth", "Jobs waiting.", ["queue"]);
    const few = registry.counter("app_total", "Things.", ["thing"]).atMost(2);
    expect(registry.describe()).toEqual([
      { name: "app_depth", type: "gauge", help: "Jobs waiting.", labels: ["queue"] },
      { name: "app_total", type: "counter", help: "Things.", labels: ["thing"] },
      expect.objectContaining({ name: "libredi_metric_series_dropped_total", type: "counter" }),
    ]);
    expect(registry.render()).not.toContain("dropped");
    for (const thing of ["a", "b", "c", "c", "a"]) few.inc({ thing });
    expect(registry.render()).toContain(
      '\nlibredi_metric_series_dropped_total{metric="app_total"} 2\n',
    );
    expect(registry.render()).toContain('app_total{thing="a"} 2');
    expect(registry.render()).not.toContain('thing="c"');
  });
});
