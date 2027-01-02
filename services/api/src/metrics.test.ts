import { Registry } from "@libredi/service-kit";
import { describe, expect, it } from "vitest";
import { type MessageFigures, startMessageMetrics } from "./metrics.ts";

function value(registry: Registry, series: string): number | undefined {
  const line = registry
    .render()
    .split("\n")
    .find((l) => l.startsWith(`${series} `));
  return line === undefined ? undefined : Number(line.slice(series.length + 1));
}

const figures = (failed: number, oldestSeconds: number): MessageFigures => ({
  states: [
    { environment: "test", state: "failed", count: failed },
    { environment: "test", state: "received", count: 3 },
    { environment: "production", state: "failed", count: 0 },
  ],
  failedUnhandled: [{ environment: "test", count: failed === 0 ? 0 : failed - 1 }],
  inProgress: [
    { environment: "test", state: "received", oldestSeconds: 0 },
    { environment: "test", state: "mapped", oldestSeconds: oldestSeconds / 2 },
  ],
  acknowledgements: [
    { environment: "test", awaited: oldestSeconds === 0 ? 0 : 2, oldestSeconds },
    { environment: "production", awaited: 0, oldestSeconds: 0 },
  ],
  nextTokenExpiry: failed === 0 ? undefined : new Date("2030-10-15T08:00:00.500Z"),
});

describe("startMessageMetrics", () => {
  it("sets the gauges from each count, a state that empties included", async () => {
    const registry = new Registry();
    const counts = [figures(2, 7200), figures(0, 0)];
    const errors: unknown[] = [];
    const metrics = startMessageMetrics({
      registry,
      intervalMs: 3_600_000,
      source: { read: async () => counts.shift() ?? figures(0, 0) },
      onError: (error) => errors.push(error),
    });
    try {
      await metrics.refresh();
      expect(value(registry, 'libredi_messages_in_state{environment="test",state="failed"}')).toBe(
        2,
      );
      expect(value(registry, 'libredi_acknowledgements_awaited{environment="test"}')).toBe(2);
      expect(value(registry, 'libredi_messages_failed_unhandled{environment="test"}')).toBe(1);
      expect(
        value(registry, 'libredi_acknowledgement_oldest_wait_seconds{environment="test"}'),
      ).toBe(7200);
      const inStep = 'libredi_message_oldest_in_progress_seconds{environment="test",state=';
      expect(value(registry, `${inStep}"mapped"}`)).toBe(3600);
      expect(value(registry, `${inStep}"received"}`)).toBe(0);
      const expiry = "libredi_api_token_next_expiry_timestamp_seconds";
      expect(value(registry, expiry)).toBe(Date.parse("2030-10-15T08:00:00Z") / 1000);
      expect(value(registry, "libredi_message_figures_timestamp_seconds")).toBeGreaterThan(0);

      await metrics.refresh();
      expect(value(registry, 'libredi_messages_in_state{environment="test",state="failed"}')).toBe(
        0,
      );
      expect(
        value(registry, 'libredi_acknowledgement_oldest_wait_seconds{environment="test"}'),
      ).toBe(0);
      expect(value(registry, expiry)).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      metrics.stop();
    }
  });

  it("counts the files of the intake from 0, so that the first after a start is seen", () => {
    const registry = new Registry();
    startMessageMetrics({
      registry,
      source: { read: () => new Promise(() => undefined) },
      onError: () => undefined,
    }).stop();
    for (const route of ["/messages", "/messages/archived"]) {
      const series = `libredi_http_requests_total{method="POST",route="${route}",status="201"}`;
      expect(value(registry, series)).toBe(0);
    }
  });

  it("tells its start time when no count has ever worked, so that the stale alert fires", async () => {
    const registry = new Registry();
    const errors: unknown[] = [];
    const before = Math.floor(Date.now() / 1000);
    const metrics = startMessageMetrics({
      registry,
      intervalMs: 3_600_000,
      source: {
        read: async () => {
          throw new Error("permission denied for table messages");
        },
      },
      onError: (error) => errors.push(error),
    });
    try {
      await metrics.refresh();
      expect(errors.length).toBeGreaterThan(0);
      // No figure, but the time: time() - max(...) grows, and LibrediMessageFiguresStale fires.
      expect(value(registry, 'libredi_messages_in_state{environment="test",state="failed"}')).toBe(
        undefined,
      );
      const stamp = value(registry, "libredi_message_figures_timestamp_seconds");
      expect(stamp).toBeGreaterThanOrEqual(before);
      expect(stamp).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
    } finally {
      metrics.stop();
    }
  });

  it("keeps the last figures and says why when a count fails", async () => {
    const registry = new Registry();
    let fail = false;
    const errors: unknown[] = [];
    const metrics = startMessageMetrics({
      registry,
      intervalMs: 3_600_000,
      source: {
        read: async () => {
          if (fail) throw new Error("connection refused");
          return figures(1, 60);
        },
      },
      onError: (error) => errors.push(error),
    });
    try {
      await metrics.refresh();
      const stamp = value(registry, "libredi_message_figures_timestamp_seconds");
      fail = true;
      await metrics.refresh();
      expect(errors).toHaveLength(1);
      expect(value(registry, 'libredi_messages_in_state{environment="test",state="failed"}')).toBe(
        1,
      );
      // The time of the last count that worked: an alert sees that the figures are old.
      expect(value(registry, "libredi_message_figures_timestamp_seconds")).toBe(stamp);
    } finally {
      metrics.stop();
    }
  });

  it("runs one count at a time", async () => {
    const registry = new Registry();
    let reads = 0;
    let release: () => void = () => {};
    const metrics = startMessageMetrics({
      registry,
      intervalMs: 3_600_000,
      source: {
        read: () => {
          reads++;
          return new Promise((resolve) => {
            release = () => resolve(figures(0, 0));
          });
        },
      },
      onError: () => {},
    });
    try {
      // The count of the start is still running: asking again waits for it.
      const again = metrics.refresh();
      expect(reads).toBe(1);
      release();
      await again;
    } finally {
      metrics.stop();
    }
  });
});
