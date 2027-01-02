// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the volumes of Compose hold ${NAME:-default}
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
  build?: string | { context?: string; dockerfile?: string; target?: string };
  user?: string | number;
  userns_mode?: string;
  devices?: unknown[];
  sysctls?: Record<string, unknown>;
  volumes?: (string | { type?: string; source?: string; target?: string; read_only?: boolean })[];
  read_only?: boolean;
  tmpfs?: string | string[];
  cap_drop?: string[];
  cap_add?: string[];
  security_opt?: string[];
  privileged?: boolean;
  network_mode?: string;
  pid?: string;
  ipc?: string;
  restart?: string;
  stop_grace_period?: string;
  shm_size?: string;
  oom_score_adj?: number;
  healthcheck?: { test?: string | string[]; disable?: boolean };
  stop_grace_period?: string;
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

  // After a crash, a memory limit reached or a restart of the machine; not after `docker compose stop`.
  it.each(services)("%s starts again by itself, unless it is a one-shot", (name, service) => {
    expect(service.restart).toBe(name === "migrate" ? "no" : "unless-stopped");
  });

  it.each(services)("%s has the time to end what it does before it is killed", (_name, service) => {
    const [, value, unit] = /^(\d+)(s|m)$/.exec(service.stop_grace_period ?? "") ?? [];
    // The services end the requests in flight within 10 s (service-kit).
    expect(Number(value) * (unit === "m" ? 60 : 1)).toBeGreaterThanOrEqual(20);
  });

  it("gives PostgreSQL room for parallel queries, within its memory, and kills it last", () => {
    const postgres = compose.services["postgres"];
    expect(mebibytes(postgres?.shm_size)).toBeGreaterThanOrEqual(256);
    expect(mebibytes(postgres?.shm_size)).toBeLessThanOrEqual(mebibytes(postgres?.mem_limit) / 2);
    expect(postgres?.oom_score_adj).toBeLessThan(0);
    for (const [name, service] of services) {
      if (name !== "postgres") expect(service.oom_score_adj ?? 0, name).toBeGreaterThanOrEqual(0);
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
interface Exceptions {
  root?: string;
  health?: string;
}
const EXCEPTIONS: Readonly<Record<string, Exceptions>> = {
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

/**
 * Where a bind may come from: a path of the repository, or one of the variables of the
 * installation whose default is such a path (LIBREDI_ARCHIVE_PATH for the archive,
 * LIBREDI_CONFIG_PATH for the configuration folder and LIBREDI_TLS_EXTRA for the extra file of
 * the TLS proxy, the last two read-only). No ".." segment anywhere, no absolute path, no other
 * variable.
 */
function isBindSourceAllowed(source: string): boolean {
  if (/(^|\/)\.\.(\/|$)/.test(source)) return false;
  if (source.startsWith("./")) return true;
  return /^\$\{(LIBREDI_ARCHIVE_PATH|LIBREDI_CONFIG_PATH|LIBREDI_TLS_EXTRA)(:?-\.\/[^}]*)?\}(\/.*)?$/.test(
    source,
  );
}

/** The archive is the one place of the host that a service may write in. */
function isArchive(source: string): boolean {
  return /^\$\{LIBREDI_ARCHIVE_PATH(:?-\.\/[^}]*)?\}(\/.*)?$/.test(source);
}

/** Why the image of a service has no health check, if so: the stage of its target, or the last. */
function imageHealthProblem(dockerfileText: string, service: Service): string | undefined {
  // What comes before the first FROM is not a stage.
  const stages = dockerfileText
    .replace(/\\\r?\n/g, " ")
    .split(/^FROM /im)
    .slice(1);
  const target = typeof service.build === "object" ? service.build.target : undefined;
  const stage =
    target === undefined
      ? stages.at(-1)
      : stages.find(
          (s) =>
            /\sAS\s+(\S+)/i.exec(s.split("\n")[0] ?? "")?.[1]?.toLowerCase() ===
            target.toLowerCase(),
        );
  if (stage === undefined) return `no stage ${target ?? ""} in its Dockerfile`;
  // The last HEALTHCHECK of the stage decides; options come before the instruction.
  const last = [...stage.matchAll(/^HEALTHCHECK\s+(.*)$/gim)].at(-1)?.[1];
  if (last === undefined) return "its image has none";
  return /^(--\S+\s+)*NONE\b/i.test(last) ? "its image has HEALTHCHECK NONE" : undefined;
}

/** What is wrong with how a service runs, each problem starting with the rule it breaks in brackets. */
function hardeningProblems(
  name: string,
  service: Service,
  dockerfileText?: string,
  exceptions: Readonly<Record<string, Exceptions>> = EXCEPTIONS,
): string[] {
  const problems: string[] = [];
  const exception = exceptions[name];

  if (exception?.root === undefined) {
    // The user is what comes before the colon of user:group, by name or by number.
    const user =
      String(service.user ?? "")
        .split(":")[0]
        ?.trim() ?? "";
    if (service.user === undefined) problems.push("[user] names no user");
    else if (user === "" || user === "root" || /^\+?0+$/.test(user)) {
      problems.push(`[user] runs as root: "${service.user}"`);
    }
  }

  if (service.read_only !== true) problems.push("[read-only] the root file system is writable");

  // In Compose, tmpfs is a string or a list. In mount options the last one wins, so the opposite
  // of each of the three must not be there at all.
  for (const mount of [service.tmpfs ?? []].flat()) {
    const options = (mount.split(":")[1] ?? "").split(",");
    for (const option of ["noexec", "nosuid", "nodev"]) {
      if (!options.includes(option)) problems.push(`[tmpfs] ${mount} lacks ${option}`);
    }
    for (const option of ["exec", "suid", "dev"]) {
      if (options.includes(option)) problems.push(`[tmpfs] ${mount} has ${option}`);
    }
  }

  if (!service.cap_drop?.includes("ALL")) problems.push("[capabilities] does not drop ALL");
  if ((service.cap_add ?? []).length > 0) problems.push("[capabilities] adds some back");
  if (service.privileged ?? false) problems.push("[capabilities] is privileged");
  if (JSON.stringify(service.security_opt) !== JSON.stringify(["no-new-privileges:true"])) {
    problems.push("[security] security_opt is not exactly no-new-privileges:true");
  }
  for (const shared of [service.network_mode, service.pid, service.ipc, service.userns_mode]) {
    if (/^(host|container:|service:|shareable)/.test(shared ?? "")) {
      problems.push(`[security] shares a namespace: ${shared}`);
    }
  }
  if ((service.devices ?? []).length > 0) problems.push("[security] has devices");
  for (const key of Object.keys(service.sysctls ?? {})) {
    if (!/^net\./.test(key)) problems.push(`[security] sysctl ${key} is not of the network`);
  }

  for (const volume of service.volumes ?? []) {
    let source: string;
    let readOnly: boolean;
    if (typeof volume === "string") {
      // source:target[:mode], where the source may hold ${NAME:-default} and the target starts
      // with /, and the mode is a list such as ro,z.
      const [, from, , mode] = /^(.*?):(\/[^:]*)(?::([\w,]+))?$/.exec(volume) ?? [];
      if (from === undefined) {
        problems.push(`[volumes] cannot read the volume "${volume}"`);
        continue;
      }
      if (/^[\w][\w-]*$/.test(from)) continue; // a named volume
      source = from;
      readOnly = (mode ?? "").split(",").includes("ro");
    } else if (volume.type === "volume") {
      continue;
    } else if (volume.type === "bind") {
      source = volume.source ?? "";
      readOnly = volume.read_only === true;
    } else {
      // tmpfs too: the in-memory folders go through the tmpfs key, where they are checked.
      problems.push(`[volumes] has a volume of type ${volume.type}`);
      continue;
    }
    if (!isBindSourceAllowed(source)) problems.push(`[volumes] mounts ${source}`);
    else if (!readOnly && !isArchive(source)) {
      problems.push(`[volumes] writes to the host at ${source}`);
    }
  }

  if (exception?.health !== undefined) {
    if (service.restart !== "no") problems.push("[health] an exception must not restart");
  } else if (service.healthcheck?.disable === true) {
    problems.push("[health] is disabled");
  } else if (service.healthcheck?.test !== undefined) {
    const test = [service.healthcheck.test].flat();
    if (String(test[0]).trim().toUpperCase() === "NONE") problems.push("[health] is NONE");
  } else if (dockerfileText === undefined) {
    problems.push("[health] has none in compose.yaml, and no image of ours");
  } else {
    const problem = imageHealthProblem(dockerfileText, service);
    if (problem !== undefined) problems.push(`[health] ${problem}`);
  }
  return problems;
}

describe("compose.yaml hardens every container", () => {
  const services = Object.entries(compose.services);
  const problemsOf = (topic: string, name: string, service: Service): string[] => {
    const file = dockerfileOf(service);
    const text = file === undefined ? undefined : readFileSync(file, "utf8");
    return hardeningProblems(name, service, text).filter((p) => p.startsWith(`[${topic}]`));
  };

  it.each(services)("%s does not run as root", (name, service) => {
    expect(problemsOf("user", name, service)).toEqual([]);
  });

  it.each(services)("%s has a read-only root file system", (name, service) => {
    expect(problemsOf("read-only", name, service)).toEqual([]);
  });

  it.each(services)(
    "%s runs nothing from the folders it may write in memory (noexec, nosuid, nodev)",
    (name, service) => {
      expect(problemsOf("tmpfs", name, service)).toEqual([]);
    },
  );

  it.each(services)(
    "%s drops every capability, adds none back, and cannot gain one",
    (name, service) => {
      expect(problemsOf("capabilities", name, service)).toEqual([]);
    },
  );

  it.each(services)(
    "%s keeps Docker's default seccomp and AppArmor profiles, and its own namespaces",
    (name, service) => {
      expect(problemsOf("security", name, service)).toEqual([]);
    },
  );

  it.each(services)(
    "%s mounts no system path of the host, nor the Docker socket, and writes to the host only in the archive",
    (name, service) => {
      expect(problemsOf("volumes", name, service)).toEqual([]);
    },
  );

  it.each(services)("%s has a health check, in compose.yaml or in its image", (name, service) => {
    expect(problemsOf("health", name, service)).toEqual([]);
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

describe("the hardening check", () => {
  const good: Service = {
    user: "1000:1000",
    read_only: true,
    tmpfs: ["/tmp:noexec,nosuid,nodev"],
    cap_drop: ["ALL"],
    security_opt: ["no-new-privileges:true"],
    healthcheck: { test: ["CMD", "true"] },
    volumes: [
      "data:/data",
      "./infra/x.conf:/etc/x.conf:ro",
      "${LIBREDI_ARCHIVE_PATH:-./data/archive}:/archive",
    ],
  };
  const dockerfile = "FROM node AS build\nRUN true\nFROM node AS run\nHEALTHCHECK CMD true\n";
  // undefined removes a key of the good service.
  type Changes = { [K in keyof Service]?: Service[K] | undefined };
  const problems = (changes: Changes, text?: string): string[] =>
    hardeningProblems("svc", { ...good, ...changes } as Service, text);
  const bind = (source: string, extra = "") => ({ volumes: [`${source}:/x${extra}`] });

  it("accepts a hardened service", () => {
    expect(problems({})).toEqual([]);
  });

  it.each([
    ["a test of NONE in a list", { test: ["NONE"] }],
    ["a test of NONE in a string", { test: "NONE" }],
    ["disable", { test: ["CMD", "true"], disable: true }],
    ["disable alone", { disable: true }],
  ])("rejects a health check switched off with %s", (_label, healthcheck) => {
    expect(problems({ healthcheck }, dockerfile)).not.toEqual([]);
  });

  it.each([
    "/var/run/docker.sock:/s:ro,z",
    "/etc:/x:z,ro",
    "/var/run/docker.sock:/s:z",
    "/etc:/x",
    "~/keys:/k:ro",
    "../secret:/k:ro",
    "${HOME}/keys:/k:ro",
    "/srv/data:/k:ro",
    "./a/../../b:/k:ro",
  ])("rejects the bind %s", (volume) => {
    expect(problems({ volumes: [volume] })).not.toEqual([]);
  });

  it.each([
    "./infra/x.conf:/etc/x.conf:ro",
    "./infra/x.conf:/etc/x.conf:z,ro",
    "${LIBREDI_ARCHIVE_PATH:-./data/archive}:/archive",
    "${LIBREDI_ARCHIVE_PATH}:/archive:z",
    "${LIBREDI_CONFIG_PATH:-./config}/secrets:/s:ro",
    "${LIBREDI_TLS_EXTRA:-./infra/caddy/x.caddy}:/x:ro",
    "pgdata:/var/lib/postgresql",
  ])("accepts the volume %s", (volume) => {
    expect(problems({ volumes: [volume] })).toEqual([]);
  });

  it("rejects a string volume that it cannot read", () => {
    expect(problems({ volumes: ["nothing"] })).not.toEqual([]);
    expect(problems({ volumes: ["/etc:relative"] })).not.toEqual([]);
  });

  it("rejects a writable bind outside the archive, in either syntax", () => {
    expect(problems(bind("./infra"))).not.toEqual([]);
    expect(problems(bind("${LIBREDI_CONFIG_PATH:-./config}/x"))).not.toEqual([]);
    expect(problems({ volumes: [{ type: "bind", source: "./infra", target: "/x" }] })).not.toEqual(
      [],
    );
    expect(
      problems({
        volumes: [{ type: "bind", source: "./infra", target: "/x", read_only: true }],
      }),
    ).toEqual([]);
  });

  it("rejects a path that only names the archive variable in its text", () => {
    expect(problems(bind("/etc/LIBREDI_ARCHIVE_PATH"))).not.toEqual([]);
    expect(problems(bind("./LIBREDI_ARCHIVE_PATH"))).not.toEqual([]);
    expect(problems(bind("${LIBREDI_ARCHIVE_PATH:-/etc}"))).not.toEqual([]);
    expect(problems(bind("${LIBREDI_ARCHIVE_PATH}/../../etc"))).not.toEqual([]);
  });

  it("rejects a long-form bind of a system path, and any other type than a bind or a volume", () => {
    expect(problems({ volumes: [{ type: "bind", source: "/etc", target: "/x" }] })).not.toEqual([]);
    expect(problems({ volumes: [{ type: "tmpfs", target: "/x" }] })).not.toEqual([]);
    expect(problems({ volumes: [{ type: "npipe", source: "p", target: "/x" }] })).not.toEqual([]);
  });

  it("reads tmpfs as a string too", () => {
    expect(problems({ tmpfs: "/tmp" })).not.toEqual([]);
    expect(problems({ tmpfs: "/tmp:noexec,nosuid,nodev" })).toEqual([]);
  });

  it.each([
    "/tmp",
    "/tmp:noexec,nosuid",
    "/tmp:noexec,nosuid,nodev,exec",
    "/tmp:noexec,nosuid,nodev,suid",
    "/tmp:noexec,nosuid,nodev,dev",
    "/tmp:exec,noexec,nosuid,nodev,exec",
  ])("rejects the in-memory folder %s", (tmpfs) => {
    expect(problems({ tmpfs: [tmpfs] })).not.toEqual([]);
  });

  it("accepts in-memory options beside the three", () => {
    expect(problems({ tmpfs: ["/tmp:size=64m,noexec,nosuid,nodev,mode=1777"] })).toEqual([]);
  });

  it.each(["root", "0", "00", "+0", "0:0", "root:root", "0:1000", ":1000", "", 0, "root:0"])(
    "rejects the user %j",
    (user) => {
      expect(problems({ user })).not.toEqual([]);
    },
  );

  it.each(["1000", "1000:0", "node", "65532:65532", "10"])("accepts the user %s", (user) => {
    expect(problems({ user })).toEqual([]);
  });

  it.each([
    ["FROM in lower case", "from node AS a\nHEALTHCHECK CMD true\nfrom node AS b\nRUN true\n"],
    ["HEALTHCHECK NONE", "FROM node\nHEALTHCHECK NONE\n"],
    ["HEALTHCHECK NONE with options", "FROM node\nHEALTHCHECK --interval=5s NONE\n"],
    ["a health check of an earlier stage", "FROM node AS a\nHEALTHCHECK CMD true\nFROM node\n"],
    ["a NONE after a health check", "FROM node\nHEALTHCHECK CMD true\nHEALTHCHECK NONE\n"],
    ["no health check", "FROM node\nRUN true\n"],
  ])("rejects an image with %s", (_label, text) => {
    expect(problems({ healthcheck: undefined }, text)).not.toEqual([]);
  });

  it("accepts a health check with options, in the stage of the build target", () => {
    const text = "FROM node AS run\nHEALTHCHECK --interval=5s CMD true\nFROM node AS other\n";
    expect(problems({ healthcheck: undefined, build: { target: "run" } }, text)).toEqual([]);
    expect(problems({ healthcheck: undefined, build: { target: "RUN" } }, text)).toEqual([]);
    expect(problems({ healthcheck: undefined }, text)).not.toEqual([]);
    expect(problems({ healthcheck: undefined, build: { target: "missing" } }, text)).not.toEqual(
      [],
    );
    expect(problems({ healthcheck: undefined }, dockerfile)).toEqual([]);
  });

  it("rejects a health check that is missing with no image of ours", () => {
    expect(problems({ healthcheck: undefined })).not.toEqual([]);
  });

  it("drops no rule from the others", () => {
    expect(problems({ read_only: false })).not.toEqual([]);
    expect(problems({ cap_drop: [] })).not.toEqual([]);
    expect(problems({ cap_add: ["NET_BIND_SERVICE"] })).not.toEqual([]);
    expect(problems({ privileged: true })).not.toEqual([]);
    expect(
      problems({ security_opt: ["seccomp:unconfined", "no-new-privileges:true"] }),
    ).not.toEqual([]);
    expect(problems({ security_opt: undefined })).not.toEqual([]);
    expect(problems({ network_mode: "host" })).not.toEqual([]);
    expect(problems({ devices: ["/dev/sda"] })).not.toEqual([]);
    expect(problems({ sysctls: { "kernel.x": 1 } })).not.toEqual([]);
  });

  // The times of a shutdown are in the code (SHUTDOWN_MS of packages/service-kit/src/run.ts, and
  // stopWithin of services/connectors/cmd/connectors/main.go): Docker must not kill before them.
  it("gives each service of Libredi more time to stop than it takes", () => {
    const code = readFileSync(join(root, "packages/service-kit/src/run.ts"), "utf8");
    const stages = /SHUTDOWN_MS = \{([^}]*)\}/.exec(code)?.[1] ?? "";
    const node = [...stages.matchAll(/: ([\d_]+)/g)].reduce(
      (sum, [, ms]) => sum + Number((ms ?? "").replaceAll("_", "")) / 1000,
      0,
    );
    const go = Number(
      /stopWithin = (\d+) \* time\.Second/.exec(
        readFileSync(join(root, "services/connectors/cmd/connectors/main.go"), "utf8"),
      )?.[1],
    );
    expect(node).toBeGreaterThan(10);
    expect(go).toBeGreaterThan(10);
    for (const name of ["api", "worker", "translator", "mcp", "web", "connectors"]) {
      const grace = Number(
        /^(\d+)s$/.exec(String((compose.services[name] as Service).stop_grace_period))?.[1],
      );
      expect(grace, name).toBeGreaterThanOrEqual((name === "connectors" ? go : node) + 2);
    }
    // In front of them, a request must not be cut before the api would end it.
    for (const name of ["proxy", "proxy-tls"]) {
      expect((compose.services[name] as Service).stop_grace_period, name).toBe("20s");
    }
  });

  describe("the exceptions", () => {
    it.each(Object.keys(EXCEPTIONS))("%s names a service of compose.yaml", (name) => {
      expect(Object.keys(compose.services)).toContain(name);
    });

    it.each(Object.entries(EXCEPTIONS))("%s is still needed", (name, exception) => {
      const service = compose.services[name] as Service;
      const file = dockerfileOf(service);
      const text = file === undefined ? undefined : readFileSync(file, "utf8");
      const without = hardeningProblems(name, service, text, {});
      if (exception.root !== undefined) {
        expect(without.filter((p) => p.startsWith("[user]"))).not.toEqual([]);
      }
      if (exception.health !== undefined) {
        expect(without.filter((p) => p.startsWith("[health]"))).not.toEqual([]);
      }
    });

    it.each(Object.entries(EXCEPTIONS))("%s gives a reason", (_name, exception) => {
      expect(Object.keys(exception).length).toBeGreaterThan(0);
      for (const reason of Object.values(exception)) expect(reason.length).toBeGreaterThan(10);
    });
  });

  // The E2E override files are merged over compose.yaml: they add ports, environment and folders,
  // and must not weaken how a container runs.
  describe.each(["e2e/compose.e2e.yaml", "e2e/compose.sftp.yaml"])("%s", (file) => {
    const override = parse(readFileSync(join(root, file), "utf8"), { merge: true }) as {
      services?: Record<string, Record<string, unknown>>;
    };
    const FORBIDDEN = [
      "user",
      "privileged",
      "cap_add",
      "cap_drop",
      "security_opt",
      "read_only",
      "tmpfs",
      "sysctls",
      "network_mode",
      "pid",
      "ipc",
      "userns_mode",
      "devices",
    ];

    it("sets nothing that hardens or weakens a container", () => {
      for (const [name, service] of Object.entries(override.services ?? {})) {
        expect(
          Object.keys(service).filter((key) => FORBIDDEN.includes(key)),
          `${file}, ${name}`,
        ).toEqual([]);
      }
    });

    // Compose reads the variables of every service, those of a profile that is off included: one
    // that only the mail part sets would stop scripts/upgrade-drill.sh, which runs without it.
    it("requires no variable for a service of a profile only", () => {
      const required = (behindProfile: boolean) =>
        Object.values(override.services ?? {})
          .filter((service) => "profiles" in service === behindProfile)
          .flatMap((service) =>
            [...JSON.stringify(service).matchAll(/\$\{(\w+):?\?/g)].map((match) => match[1]),
          );
      const always = required(false);
      expect(required(true).filter((name) => !always.includes(name))).toEqual([]);
    });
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
