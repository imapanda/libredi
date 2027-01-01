import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

/*
 * compose.monitoring.yaml adds Prometheus, Alertmanager and node_exporter to compose.yaml (#457,
 * docs/monitoring.md). Its images are pinned by digest, its containers are bounded and locked down
 * like those of compose.yaml, only Alertmanager reaches the Internet, and every service that
 * prometheus.yml scrapes serves its metrics.
 */

const read = (path: string) =>
  readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), "utf8");

interface Service {
  image?: string;
  user?: string;
  read_only?: boolean;
  cap_drop?: string[];
  security_opt?: string[];
  mem_limit?: string;
  memswap_limit?: string;
  cpus?: number;
  pids_limit?: number;
  networks?: string[];
  environment?: Record<string, string>;
  logging?: { driver?: string; options?: Record<string, string> };
  ports?: unknown;
  healthcheck?: { test?: string[] };
}

const overlay = parse(read("compose.monitoring.yaml"), { merge: true }) as {
  services: Record<string, Service>;
  networks: Record<string, { internal?: boolean } | null>;
};
const compose = parse(read("compose.yaml"), { merge: true }) as {
  services: Record<string, Service>;
  networks: Record<string, { internal?: boolean } | null>;
};
const prometheus = parse(read("infra/observability/prometheus/prometheus.yml")) as {
  alerting: { alertmanagers: { static_configs: { targets: string[] }[] }[] };
  scrape_configs: {
    job_name: string;
    dns_sd_configs?: { names: string[]; port: number }[];
    static_configs?: { targets: string[] }[];
  }[];
};

const added = Object.entries(overlay.services).filter(([name]) => !(name in compose.services));
const network = (name: string) => overlay.networks[name] ?? compose.networks[name];

describe("compose.monitoring.yaml", () => {
  it("adds Prometheus, Alertmanager and node_exporter", () => {
    expect(added.map(([name]) => name).sort()).toEqual([
      "alertmanager",
      "node-exporter",
      "prometheus",
    ]);
  });

  it.each(added)(
    "pins %s by version and digest, and bounds and locks it down",
    (_name, service) => {
      expect(service.image).toMatch(/^prom\/[a-z-]+:v\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/);
      expect(service.read_only).toBe(true);
      expect(service.cap_drop).toEqual(["ALL"]);
      expect(service.security_opt).toContain("no-new-privileges:true");
      expect(service.mem_limit).toMatch(/^\d+[mg]$/);
      expect(service.memswap_limit).toBe(service.mem_limit);
      expect(service.cpus).toBeGreaterThan(0);
      expect(service.pids_limit).toBeGreaterThan(0);
      expect(service.logging?.driver).toBe("json-file");
      expect(service.logging?.options?.["max-size"]).toMatch(/^\d+m$/);
      expect(Number(service.logging?.options?.["max-file"])).toBeGreaterThanOrEqual(1);
      expect(service.healthcheck?.test?.length).toBeGreaterThan(0);
      // Nothing is published on the host.
      expect(service.ports).toBeUndefined();
    },
  );

  it("uses the version of Prometheus whose promtool checks the rules", () => {
    const pinned = /PROMETHEUS_VERSION=(\S+)/.exec(read("scripts/check-observability.sh"))?.[1];
    expect(overlay.services["prometheus"]?.image).toContain(`:v${pinned}@`);
    const amtool = /ALERTMANAGER_VERSION=(\S+)/.exec(read("scripts/check-observability.sh"))?.[1];
    expect(overlay.services["alertmanager"]?.image).toContain(`:v${amtool}@`);
  });

  it("lets only Alertmanager reach the Internet, on a network of its own", () => {
    for (const [name, service] of added) {
      const open = (service.networks ?? []).filter((n) => network(n)?.internal !== true);
      if (name === "alertmanager") expect(open).toEqual(["alerting"]);
      else expect(open).toEqual([]);
    }
    expect(network("monitoring")?.internal).toBe(true);
    // The MCP server's network for its metrics has Prometheus and the MCP server only.
    const onMetricsMcp = Object.entries({ ...compose.services, ...overlay.services })
      .filter(([name]) =>
        [
          ...(compose.services[name]?.networks ?? []),
          ...(overlay.services[name]?.networks ?? []),
        ].includes("metrics-mcp"),
      )
      .map(([name]) => name)
      .sort();
    expect(onMetricsMcp).toEqual(["mcp", "prometheus"]);
    // No service of compose.yaml is on the network that Alertmanager sends from.
    for (const service of Object.values(compose.services)) {
      expect(service.networks ?? []).not.toContain("alerting");
    }
  });

  it("runs Alertmanager and node_exporter as the user who owns their folders", () => {
    for (const name of ["alertmanager", "node-exporter"]) {
      expect(overlay.services[name]?.user).toMatch(
        /^\$\{LIBREDI_UID:\?.*\}:\$\{LIBREDI_GID:\?.*\}$/,
      );
    }
  });

  it("serves the metrics of every service that Prometheus scrapes, where it scrapes them", () => {
    const job = prometheus.scrape_configs.find((c) => c.job_name === "libredi");
    const scraped = job?.dns_sd_configs?.flatMap((c) => c.names) ?? [];
    expect(scraped.length).toBeGreaterThan(0);
    for (const name of scraped) {
      expect(compose.services[name], name).toBeDefined();
      expect(overlay.services[name]?.environment?.["METRICS_PORT"], name).toBe(
        String(job?.dns_sd_configs?.[0]?.port),
      );
      // Prometheus shares an internal network with it.
      const shared = [
        ...(compose.services[name]?.networks ?? []),
        ...(overlay.services[name]?.networks ?? []),
      ].filter(
        (n) =>
          (overlay.services["prometheus"]?.networks ?? []).includes(n) &&
          network(n)?.internal === true,
      );
      expect(shared.length, name).toBeGreaterThan(0);
    }
    // Every TypeScript and Go service of compose.yaml that serves metrics is scraped.
    const serving = Object.keys(overlay.services).filter(
      (name) => overlay.services[name]?.environment?.["METRICS_PORT"] !== undefined,
    );
    expect(serving.sort()).toEqual([...scraped].sort());
  });

  it("sends the alerts to its Alertmanager, and scrapes its node_exporter", () => {
    expect(prometheus.alerting.alertmanagers[0]?.static_configs[0]?.targets).toEqual([
      "alertmanager:9093",
    ]);
    const host = prometheus.scrape_configs.find((c) => c.job_name === "libredi-host");
    expect(host?.static_configs?.[0]?.targets).toEqual(["node-exporter:9100"]);
  });
});
