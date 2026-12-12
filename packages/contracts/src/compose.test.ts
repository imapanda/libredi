import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

/*
 * The limits of the containers in compose.yaml. A container with no limit can take the whole host
 * (the services are meant to share one machine), so every service has all three, and none is given
 * less than a multiple of the budget at rest of ADR 10, section 7.
 */

interface Service {
  environment?: Record<string, string>;
  logging?: { driver?: string; options?: Record<string, string> };
  mem_limit?: string;
  memswap_limit?: string;
  cpus?: number;
  pids_limit?: number;
  image?: string;
  build?: string | { context?: string; dockerfile?: string };
  user?: string;
  userns_mode?: string;
  devices?: unknown[];
  sysctls?: Record<string, unknown>;
  volumes?: (string | { type?: string; source?: string; read_only?: boolean })[];
  read_only?: boolean;
  tmpfs?: string[];
  cap_drop?: string[];
  cap_add?: string[];
  security_opt?: string[];
  privileged?: boolean;
  network_mode?: string;
  pid?: string;
  ipc?: string;
  restart?: string;
  healthcheck?: { test?: unknown; disable?: boolean };
}

const root = fileURLToPath(new URL("../../../", import.meta.url));
const compose = parse(readFileSync(join(root, "compose.yaml"), "utf8"), { merge: true }) as {
  services: Record<string, Service>;
};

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
 * How every container runs (docs/operations.md, "How the containers run"): not as root, on a
 * read-only root file system, with no capability and no way to gain one, under Docker's default
 * seccomp profile, with a health check. A service that cannot is listed here with the reason, and
 * a new one fails these tests until it does the same.
 */
const EXCEPTIONS: Readonly<
  Record<string, { root?: string; capabilities?: string[]; health?: string }>
> = {
  "proxy-tls": {
    root: "its volume of certificates was written by root by the releases before; moving it to a user is an upgrade step of its own",
  },
  migrate: { health: "a one-shot that applies the migrations and exits" },
};

/** The Dockerfile a service is built from, if it is built. */
function dockerfileOf(service: Service): string | undefined {
  if (service.build === undefined) return undefined;
  if (typeof service.build === "string") return join(root, service.build, "Dockerfile");
  return join(root, service.build.context ?? ".", service.build.dockerfile ?? "Dockerfile");
}

describe("compose.yaml hardens every container", () => {
  const services = Object.entries(compose.services);

  it.each(services)("%s does not run as root", (name, service) => {
    if (EXCEPTIONS[name]?.root !== undefined) return;
    expect(service.user, `${name} must name its user`).toBeDefined();
    expect(String(service.user)).not.toMatch(/^(0|root)(:|$)/);
  });

  it.each(services)("%s has a read-only root file system", (_name, service) => {
    expect(service.read_only).toBe(true);
  });

  it.each(services)(
    "%s runs nothing from the folders it may write in memory (noexec, nosuid, nodev)",
    (_name, service) => {
      for (const mount of service.tmpfs ?? []) {
        const options = (mount.split(":")[1] ?? "").split(",");
        expect(options, mount).toEqual(expect.arrayContaining(["noexec", "nosuid", "nodev"]));
      }
    },
  );

  it.each(services)(
    "%s drops every capability, adds back only what it needs, and cannot gain one",
    (name, service) => {
      expect(service.cap_drop).toContain("ALL");
      expect(service.cap_add ?? []).toEqual(EXCEPTIONS[name]?.capabilities ?? []);
      expect(service.security_opt).toContain("no-new-privileges:true");
      expect(service.privileged ?? false).toBe(false);
    },
  );

  it.each(services)(
    "%s keeps Docker's default seccomp and AppArmor profiles, and its own namespaces",
    (_name, service) => {
      // no-new-privileges only: anything else changes a profile or a label of the default.
      expect(service.security_opt).toEqual(["no-new-privileges:true"]);
      for (const shared of [service.network_mode, service.pid, service.ipc, service.userns_mode]) {
        expect(shared ?? "").not.toMatch(/^(host|container:|service:|shareable)/);
      }
      expect(service.devices ?? []).toEqual([]);
      // Settings of the container's own network namespace only.
      for (const name of Object.keys(service.sysctls ?? {})) expect(name).toMatch(/^net\./);
    },
  );

  it.each(services)(
    "%s mounts no system path of the host, nor the Docker socket, and writes to the host only in the archive",
    (name, service) => {
      for (const volume of service.volumes ?? []) {
        // source:target[:mode], where the source may hold ${NAME:-default} and the target starts with /.
        const [, source, mode] =
          typeof volume === "string" ? (/^(.*?):\/[^:]*(?::(\w+))?$/.exec(volume) ?? []) : [];
        const host = typeof volume === "string" ? (source ?? "") : (volume.source ?? "");
        const bind = typeof volume === "string" ? /^[./~$]/.test(host) : volume.type === "bind";
        if (!bind) continue;
        expect(host, name).not.toMatch(
          /docker\.sock|^\/(etc|proc|sys|dev|var\/run|run|boot)?(\/|$)/,
        );
        const readOnly = typeof volume === "string" ? mode === "ro" : volume.read_only === true;
        if (!readOnly) expect(host, `${name} writes to the host`).toMatch(/LIBREDI_ARCHIVE_PATH/);
      }
    },
  );

  it.each(services)("%s has a health check, in compose.yaml or in its image", (name, service) => {
    if (EXCEPTIONS[name]?.health !== undefined) {
      expect(service.restart).toBe("no");
      return;
    }
    if (service.healthcheck?.test !== undefined) {
      expect(service.healthcheck.disable ?? false).toBe(false);
      return;
    }
    const dockerfile = dockerfileOf(service);
    expect(
      dockerfile,
      `${name} has no health check in compose.yaml, and no image of ours`,
    ).toBeDefined();
    // In the stage that is the image, the last one, and not HEALTHCHECK NONE.
    const stages = readFileSync(dockerfile as string, "utf8").split(/^FROM /m);
    expect(stages.at(-1)).toMatch(/^HEALTHCHECK (?!NONE)/m);
    expect(service.healthcheck?.disable ?? false).toBe(false);
  });

  it("lets the published images change nothing of it", () => {
    const images = parse(readFileSync(join(root, "compose.images.yaml"), "utf8"), {
      customTags: [{ tag: "!reset", resolve: () => null }],
    }) as { services: Record<string, Record<string, unknown>> };
    for (const [name, service] of Object.entries(images.services)) {
      expect(Object.keys(service).sort(), name).toEqual(["build", "image"]);
    }
  });
});

describe("the SFTP gateway of compose.yaml", () => {
  // SFTPGo writes an upload in place unless upload_mode is 1: a stalled or broken upload would sit
  // in the partner's in/ folder, where the connectors' sweeper (#421) takes files older than a
  // few minutes, and be recorded cut short.
  it("writes uploads atomically, so that in/ only ever holds whole files", () => {
    expect(compose.services["sftp-gateway"]?.environment?.["SFTPGO_COMMON__UPLOAD_MODE"]).toBe("1");
  });
});
