import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

/*
 * The limits of the containers in compose.yaml. A container with no limit can take the whole host
 * (the services are meant to share one machine), so every service has all three, and none is given
 * less than a multiple of the budget at rest of ADR 10, section 7.
 */

interface Service {
  logging?: { driver?: string; options?: Record<string, string> };
  mem_limit?: string;
  memswap_limit?: string;
  cpus?: number;
  pids_limit?: number;
  logging?: { driver?: string; options?: Record<string, string> };
}

const compose = parse(
  readFileSync(fileURLToPath(new URL("../../../compose.yaml", import.meta.url)), "utf8"),
  { merge: true },
) as { services: Record<string, Service> };

/** `512m`, `1g`, in MiB. */
function mebibytes(size: string | undefined): number {
  const match = /^(\d+)([mg])$/.exec(size ?? "");
  if (match === null) throw new Error(`"${size}" is not a size like 512m or 1g`);
  return Number(match[1]) * (match[2] === "g" ? 1024 : 1);
}

/** What ADR 10 says a service may use when it is idle, in MiB, and how many times it is given. */
const TYPESCRIPT = { budget: 150, times: 3, services: ["api", "worker", "translator", "mcp"] };
const GO = { budget: 50, times: 3, services: ["connectors"] };

describe("compose.yaml gives every container a limit", () => {
  const services = Object.entries(compose.services);

  it("has the services that the limits below are about", () => {
    const names = services.map(([name]) => name);
    for (const name of [...TYPESCRIPT.services, ...GO.services, "postgres", "proxy"]) {
      expect(names).toContain(name);
    }
  });

  it.each(services)(
    "%s has a limit on memory, on swap, on CPU and on processes",
    (_name, service) => {
      expect(mebibytes(service.mem_limit)).toBeGreaterThan(0);
      // The same figure: a service over its limit is stopped, it does not swap.
      expect(service.memswap_limit).toBe(service.mem_limit);
      expect(service.cpus).toBeGreaterThan(0);
      expect(service.pids_limit).toBeGreaterThan(0);
    },
  );

  it("gives a TypeScript service at least three times its budget at rest, and a Go service as well", () => {
    for (const { budget, times, services: names } of [TYPESCRIPT, GO]) {
      for (const name of names) {
        expect(
          mebibytes(compose.services[name]?.mem_limit),
          `${name} must have at least ${times} x ${budget} MiB`,
        ).toBeGreaterThanOrEqual(times * budget);
      }
    }
  });

  // Logs are customer data (ADR 14): each container's are rotated, a bounded size kept.
  it.each(services)("%s rotates its logs, keeping at most about 100 MB", (_name, service) => {
    expect(service.logging?.driver).toBe("json-file");
    const size = mebibytes(service.logging?.options?.["max-size"]);
    const files = Number(service.logging?.options?.["max-file"]);
    expect(size).toBeGreaterThan(0);
    expect(files).toBeGreaterThan(0);
    expect(size * files).toBeLessThanOrEqual(100);
  });

  it("gives no service but PostgreSQL more than 1 GiB: a limit that high is no limit", () => {
    for (const [name, service] of services) {
      if (name !== "postgres") expect(mebibytes(service.mem_limit), name).toBeLessThanOrEqual(1024);
    }
  });

  it("lets the translator hold a worker process of the mapping pool per CPU it has", () => {
    // A worker process takes about 77 MiB (packages/mapping/README.md); the pool has one per CPU.
    const translator = compose.services["translator"];
    expect(mebibytes(translator?.mem_limit)).toBeGreaterThanOrEqual(
      100 + 80 * (translator?.cpus ?? 0),
    );
  });

  it("keeps a limit on processes above what a service starts: threads count, and so do worker processes", () => {
    const translator = compose.services["translator"];
    // A process of the pool has about ten threads of its own.
    expect(translator?.pids_limit).toBeGreaterThanOrEqual(64 + 24 * (translator?.cpus ?? 0));
  });
});

/*
 * The logs of the containers. Docker's json-file logs grow without end unless they are given a
 * size and a number of files, and on one machine they share the disk with the database and the
 * archive (docs/operations.md, "What is kept, and for how long").
 */
describe("compose.yaml bounds the logs of every container", () => {
  it.each(Object.entries(compose.services))("%s keeps at most 100 MB of logs", (_name, service) => {
    expect(service.logging?.driver).toBe("json-file");
    const size = service.logging?.options?.["max-size"];
    const files = Number(service.logging?.options?.["max-file"]);
    expect(size).toMatch(/^\d+m$/);
    expect(Number.isInteger(files) && files >= 1).toBe(true);
    expect(mebibytes(size) * files).toBeLessThanOrEqual(100);
  });
});
