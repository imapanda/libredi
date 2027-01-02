import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

/*
 * Who may talk to whom, and who may reach the Internet (#612): every network of the Compose files,
 * what it lets through, and the services on it. A service that joins another network, a network
 * that is no longer internal or a new one fails here until the tables below say so, with a reason.
 * scripts/smoke-compose.sh tries the connections on the running stack.
 */

interface Network {
  internal?: boolean;
  external?: boolean;
  driver?: string;
  driver_opts?: Record<string, string>;
}
interface Service {
  networks?: string[] | Record<string, unknown>;
  network_mode?: string;
  ports?: unknown[];
  dns?: string | string[];
}
interface Compose {
  networks: Record<string, Network | null>;
  services: Record<string, Service>;
}

/**
 * What a network lets its containers do:
 * - `internal`: talk to each other, and nothing else. No route out, and the machine has no address
 *   on it, so that neither reaches the other.
 * - `published`: also answer on a published port. They cannot open a connection to the Internet:
 *   their addresses are not masqueraded, so no answer comes back. Docker still resolves outside
 *   names there, unless the service asks no resolver for them (`dns: 127.0.0.1`).
 * - `outbound`: also open connections to any host.
 */
type Kind = "internal" | "published" | "outbound";
type Topology = Record<string, { kind: Kind; services: string[] }>;

const STACK: Topology = {
  // One network per published port, so that none of them reaches another's container.
  "edge-http": { kind: "published", services: ["proxy"] },
  "edge-sftp": { kind: "published", services: ["sftp-gateway"] },
  // Certificates of Let's Encrypt.
  "edge-tls": { kind: "outbound", services: ["proxy-tls"] },
  // The transports of partners, and the mail relay and webhooks of the alerts.
  egress: { kind: "outbound", services: ["connectors"] },
  app: { kind: "internal", services: ["api", "mcp", "proxy", "proxy-tls", "web"] },
  data: { kind: "internal", services: ["api", "connectors", "migrate", "postgres", "worker"] },
  sftp: { kind: "internal", services: ["connectors", "postgres", "sftp-gateway"] },
  translate: { kind: "internal", services: ["translator", "worker"] },
};

/** What compose.monitoring.yaml adds to it. */
const MONITORED: Topology = {
  ...STACK,
  data: { kind: "internal", services: [...services("data"), "prometheus"].sort() },
  translate: { kind: "internal", services: [...services("translate"), "prometheus"].sort() },
  monitoring: { kind: "internal", services: ["alertmanager", "node-exporter", "prometheus"] },
  "metrics-mcp": { kind: "internal", services: ["mcp", "prometheus"] },
  // The mail relay, the webhooks and the heartbeat of the alerts.
  alerting: { kind: "outbound", services: ["alertmanager"] },
};

/** What compose.as2.yaml adds to it. Partners reach the gateway through the proxies. */
const WITH_AS2: Topology = {
  ...STACK,
  as2: {
    kind: "internal",
    services: ["as2-gateway", "as2-receiver", "connectors", "proxy", "proxy-tls"],
  },
};

/** What compose.shadow.yaml changes: the connectors' way out leads nowhere. */
const SHADOW: Topology = { ...STACK, egress: { kind: "internal", services: ["connectors"] } };

/** The stack with each file of the root that is added to compose.yaml. */
const OVERLAYS: Readonly<Record<string, Topology>> = {
  "compose.as2.yaml": WITH_AS2,
  "compose.images.yaml": STACK,
  "compose.monitoring.yaml": MONITORED,
  // The log of PostgreSQL goes to a folder of the machine, and from there to a bucket by a script of
  // the machine: the database gains no network.
  "compose.pitr.yaml": STACK,
  "compose.shadow.yaml": SHADOW,
};

/**
 * The files of e2e/, each with the stack that its script adds it to, and the networks that it gives
 * to our services for the run: for the port of a service whose own networks are internal.
 */
const RUNS: Readonly<Record<string, { on: string[]; adds: Topology }>> = {
  "compose.as2.yaml": {
    on: ["compose.as2.yaml"],
    adds: { "e2e-api": { kind: "published", services: ["api"] } },
  },
  "compose.assistant.yaml": {
    on: [],
    adds: { "assistant-run": { kind: "outbound", services: ["api", "mcp"] } },
  },
  "compose.e2e.yaml": {
    on: [],
    adds: { "e2e-api": { kind: "published", services: ["api"] } },
  },
  "compose.sftp.yaml": { on: [], adds: {} },
};

function services(network: string): string[] {
  return STACK[network]?.services ?? [];
}

const read = (path: string): Compose =>
  parse(readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), "utf8"), {
    merge: true,
    customTags: [{ tag: "!reset", resolve: () => null }],
  }) as Compose;

/** The Compose files of a folder of the repository, but for compose.yaml itself. */
const overlaysIn = (folder: string): string[] =>
  readdirSync(fileURLToPath(new URL(`../../../${folder}`, import.meta.url)))
    .filter((name) => /^compose\..+\.ya?ml$/.test(name))
    // An operator's own, which Git ignores.
    .filter((name) => !name.startsWith("compose.override."))
    .sort();

const networksOf = (service: Service): string[] =>
  Array.isArray(service.networks) ? service.networks : Object.keys(service.networks ?? {});

/** The files as `docker compose --file a --file b` merges them, for what matters here. */
function merge(...files: Partial<Compose>[]): Compose {
  const merged: Compose = { networks: {}, services: {} };
  for (const file of files) {
    for (const [name, network] of Object.entries(file.networks ?? {})) {
      const before = merged.networks[name];
      merged.networks[name] = {
        ...before,
        ...network,
        driver_opts: { ...before?.driver_opts, ...network?.driver_opts },
      };
    }
    for (const [name, service] of Object.entries(file.services ?? {})) {
      const before = merged.services[name] ?? {};
      merged.services[name] = {
        ...before,
        ...service,
        networks: [...new Set([...networksOf(before), ...networksOf(service)])],
        ports: [...(before.ports ?? []), ...(service.ports ?? [])],
      };
    }
  }
  return merged;
}

const GATEWAY_MODE = "com.docker.network.bridge.gateway_mode_ipv4";
const MASQUERADE = "com.docker.network.bridge.enable_ip_masquerade";

function kindOf(name: string, network: Network | null | undefined): Kind {
  // Of another project, or of a driver whose options these are not: nothing says what it allows.
  if (network?.external === true) throw new Error(`the network ${name} is external`);
  if (network?.driver !== undefined && network.driver !== "bridge") {
    throw new Error(`the network ${name} has the driver ${network.driver}`);
  }
  if (network?.internal === true) {
    if (network.driver_opts?.[GATEWAY_MODE] === "isolated") return "internal";
    throw new Error(`the network ${name} is internal, but the machine has an address on it`);
  }
  return network?.driver_opts?.[MASQUERADE] === "false" ? "published" : "outbound";
}

/** Each network that a service is on, what it allows, and its services. */
function topology(compose: Compose): Topology {
  const found: Topology = {};
  for (const [name, service] of Object.entries(compose.services)) {
    if (service.network_mode !== undefined && service.network_mode !== "none") {
      throw new Error(`${name} has the network mode ${service.network_mode}`);
    }
    const joined = networksOf(service);
    // Compose puts a service that names no network on `default`, which reaches the Internet.
    for (const network of joined.length > 0 ? joined : ["default"]) {
      if (network !== "default" && !(network in compose.networks)) {
        throw new Error(`${name} is on ${network}, which is not defined`);
      }
      found[network] ??= { kind: kindOf(network, compose.networks[network]), services: [] };
      found[network].services.push(name);
    }
  }
  for (const { services: names } of Object.values(found)) names.sort();
  return found;
}

const outbound = (of: Topology): string[] =>
  Object.values(of)
    .filter(({ kind }) => kind === "outbound")
    .flatMap(({ services: names }) => names)
    .sort();

const neighbours = (of: Topology, service: string): string[] => [
  ...new Set(
    Object.values(of)
      .filter(({ services: names }) => names.includes(service))
      .flatMap(({ services: names }) => names)
      .filter((name) => name !== service)
      .sort(),
  ),
];

/** The services whose published ports Docker would publish nowhere, without a word. */
const portsWithoutNetwork = (compose: Compose): string[] =>
  Object.entries(compose.services)
    .filter(([, service]) => (service.ports ?? []).length > 0)
    .filter(([, service]) =>
      networksOf(service).every((name) => compose.networks[name]?.internal === true),
    )
    .map(([name]) => name);

/** The services that reach no outside host, and yet have a resolver for outside names. */
const resolvingOutside = (compose: Compose): string[] => {
  const found = topology(compose);
  const open = outbound(found);
  return Object.values(found)
    .filter(({ kind }) => kind === "published")
    .flatMap(({ services: names }) => names)
    .filter((name) => !open.includes(name))
    .filter((name) => {
      const servers = [compose.services[name]?.dns ?? []].flat();
      return servers.length === 0 || servers.some((server) => server !== "127.0.0.1");
    })
    .sort();
};

const compose = read("compose.yaml");

describe("the networks of compose.yaml", () => {
  it("are those of the table, each with the services of the table and no other", () => {
    expect(topology(merge(compose))).toEqual(STACK);
    expect(Object.keys(compose.networks).sort()).toEqual(Object.keys(STACK).sort());
  });

  it("have a table for every file that is added to it", () => {
    expect(overlaysIn(".")).toEqual(Object.keys(OVERLAYS));
    expect(overlaysIn("e2e")).toEqual(Object.keys(RUNS));
  });

  it.each(Object.entries(OVERLAYS))("are those of its table with %s", (file, table) => {
    const stack = merge(compose, read(file));
    expect(topology(stack)).toEqual(table);
    expect(Object.keys(stack.networks).sort()).toEqual(Object.keys(table).sort());
    expect(portsWithoutNetwork(stack)).toEqual([]);
    expect(resolvingOutside(stack)).toEqual([]);
  });

  it("let only the connectors, the HTTPS proxy and Alertmanager open connections to the Internet", () => {
    expect(outbound(STACK)).toEqual(["connectors", "proxy-tls"]);
    expect(outbound(MONITORED)).toEqual(["alertmanager", "connectors", "proxy-tls"]);
    expect(outbound(WITH_AS2)).toEqual(["connectors", "proxy-tls"]);
  });

  it("let only the HTTPS proxy, for its certificates, in shadow mode", () => {
    expect(outbound(SHADOW)).toEqual(["proxy-tls"]);
  });

  it("keep the AS2 gateway, which partners reach, with the proxies and the connectors alone", () => {
    expect(neighbours(WITH_AS2, "as2-gateway")).toEqual([
      "as2-receiver",
      "connectors",
      "proxy",
      "proxy-tls",
    ]);
  });

  it("keep the SFTP gateway, which partners reach, away from everything but what it needs", () => {
    expect(neighbours(MONITORED, "sftp-gateway")).toEqual(["connectors", "postgres"]);
  });

  it("keep PostgreSQL away from the proxies, the MCP server, the console and the translator", () => {
    expect(neighbours(STACK, "postgres")).toEqual([
      "api",
      "connectors",
      "migrate",
      "sftp-gateway",
      "worker",
    ]);
  });

  it("keep the translator, which runs the mappings, with the worker alone", () => {
    expect(neighbours(STACK, "translator")).toEqual(["worker"]);
  });

  it("carry every published port, and let no service that reaches no outside host resolve outside names", () => {
    expect(portsWithoutNetwork(compose)).toEqual([]);
    expect(resolvingOutside(merge(compose))).toEqual([]);
  });
});

/*
 * What `docker compose up` does not change on an installation that upgrades: Docker refuses to
 * remove a network that the containers of the version before are on, and Compose before 2.31 keeps
 * it as it was. Add the networks of each release here, and never change one: a network with other
 * options is another network, with another name.
 */
const RELEASED: Readonly<Record<string, Readonly<Record<string, Network | null>>>> = {
  "1.0.0-rc.1": { edge: null, db: { internal: true }, work: { internal: true }, egress: null },
};

describe("an installation that upgrades", () => {
  it.each(Object.entries(RELEASED))(
    "from %s keeps no network of the same name with other options",
    (_version, networks) => {
      for (const [name, released] of Object.entries(networks)) {
        if (name in compose.networks) expect(compose.networks[name], name).toEqual(released);
      }
    },
  );
});

describe.each(Object.entries(RUNS))("the networks with e2e/%s", (file, { on, adds }) => {
  const installed = merge(compose, ...on.map(read));
  const stack = merge(installed, read(`e2e/${file}`));

  it("are the stack's, but for the ports that the run calls", () => {
    const ours = Object.fromEntries(
      Object.entries(topology(stack)).map(([name, { kind, services: names }]) => [
        name,
        { kind, services: names.filter((service) => service in installed.services) },
      ]),
    );
    expect(ours).toEqual({ ...topology(installed), ...adds });
  });

  it("carry every published port", () => {
    expect(portsWithoutNetwork(stack)).toEqual([]);
  });
});

describe("the check of the networks", () => {
  /** compose.yaml, changed. */
  const changed = (change: (copy: Compose) => void): Compose => {
    const copy = structuredClone(compose);
    change(copy);
    return merge(copy);
  };
  const serviceOf = (copy: Compose, name: string): Service => {
    const service = copy.services[name];
    if (service === undefined) throw new Error(`no service ${name}`);
    return service;
  };

  it.each(["app", "data", "sftp", "translate"])("sees that %s is no longer internal", (name) => {
    const copy = changed((c) => {
      c.networks[name] = { ...c.networks[name], internal: false };
    });
    expect(topology(copy)[name]?.kind).toBe("outbound");
  });

  it.each(["app", "data", "sftp", "translate"])("sees that the machine is on %s", (name) => {
    const copy = changed((c) => {
      c.networks[name] = { internal: true };
    });
    expect(() => topology(copy)).toThrow(`${name} is internal, but the machine has an address`);
  });

  it.each(["edge-http", "edge-sftp"])("sees that %s reaches the Internet", (name) => {
    const copy = changed((c) => {
      c.networks[name] = null;
    });
    expect(topology(copy)[name]?.kind).toBe("outbound");
  });

  it.each(["api", "mcp", "web", "worker", "translator", "postgres", "sftp-gateway"])(
    "sees that %s gains Internet access, by a network or by naming none",
    (name) => {
      const joins = changed((c) => {
        const service = serviceOf(c, name);
        service.networks = [...networksOf(service), "egress"];
      });
      expect(outbound(topology(joins))).toContain(name);
      const namesNone = changed((c) => {
        delete serviceOf(c, name).networks;
      });
      expect(outbound(topology(namesNone))).toContain(name);
    },
  );

  it("reads networks given as a mapping", () => {
    const copy = changed((c) => {
      serviceOf(c, "web").networks = { app: null, egress: { aliases: ["web"] } };
    });
    expect(outbound(topology(copy))).toContain("web");
  });

  it("refuses a network that it cannot read: external, of another driver, or a network mode", () => {
    for (const network of [{ external: true }, { driver: "macvlan" }] as Network[]) {
      const copy = changed((c) => {
        c.networks["app"] = network;
      });
      expect(() => topology(copy)).toThrow("the network app");
    }
    const mode = changed((c) => {
      serviceOf(c, "web").network_mode = "bridge";
    });
    expect(() => topology(mode)).toThrow("web has the network mode bridge");
  });

  it.each([undefined, "1.1.1.1", ["127.0.0.1", "1.1.1.1"]])(
    "sees that the SFTP gateway resolves outside names with the resolvers %j",
    (dns) => {
      const copy = changed((c) => {
        const service = serviceOf(c, "sftp-gateway");
        if (dns === undefined) delete service.dns;
        else service.dns = dns;
      });
      expect(resolvingOutside(copy)).toEqual(["sftp-gateway"]);
    },
  );

  it("sees a port published on internal networks only", () => {
    const copy = changed((c) => {
      serviceOf(c, "api").ports = ["127.0.0.1:8081:8080"];
    });
    expect(portsWithoutNetwork(copy)).toEqual(["api"]);
  });
});
