import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

/*
 * What docs/threat-model.md says of compose.yaml and no other test keeps: which services have a way
 * out of the machine, who holds the password of the database's owner and the private sealing keys,
 * and that what is pulled from a registry is pinned by digest. And what docs/observability.md says
 * of the level of the logs. How a container runs is in
 * compose.test.ts, the published ports in compose-tls.test.ts.
 */

interface Service {
  environment?: Record<string, string>;
  env_file?: unknown;
  secrets?: unknown;
  image?: string;
  networks?: string[];
}

const root = fileURLToPath(new URL("../../../", import.meta.url));
const compose = parse(readFileSync(join(root, "compose.yaml"), "utf8"), { merge: true }) as {
  networks: Record<string, { internal?: boolean } | null>;
  services: Record<string, Service>;
};
const services = Object.entries(compose.services);
const internal = (network: string) => compose.networks[network]?.internal === true;

/** The services that have a variable whose value in compose.yaml reads `name` of .env. */
const holders = (name: string) =>
  services
    .filter(([, service]) =>
      Object.values(service.environment ?? {}).some((value) =>
        new RegExp(`\\$\\{${name}\\b`).test(String(value)),
      ),
    )
    .map(([service]) => service)
    .sort();

describe("the networks of compose.yaml", () => {
  it.each(services)("%s names its networks: the default one reaches the Internet", (_, service) => {
    expect(service.networks?.length).toBeGreaterThan(0);
    for (const network of service.networks ?? []) expect(compose.networks).toHaveProperty(network);
  });

  it.each(["postgres", "migrate", "worker", "translator"])("%s has no way out", (name) => {
    for (const network of compose.services[name]?.networks ?? []) {
      expect(internal(network), `${name} is on ${network}`).toBe(true);
    }
  });

  it("gives the network of the transports to the connectors alone", () => {
    expect(internal("egress")).toBe(false);
    const names = services.filter(([, { networks }]) => networks?.includes("egress"));
    expect(names.map(([name]) => name)).toEqual(["connectors"]);
  });

  it("keeps the translator away from PostgreSQL: they share no network", () => {
    const database = compose.services["postgres"]?.networks ?? [];
    expect(database.length).toBeGreaterThan(0);
    for (const network of compose.services["translator"]?.networks ?? []) {
      expect(database).not.toContain(network);
    }
  });
});

describe("the logs of compose.yaml", () => {
  it("have one level, LIBREDI_LOG_LEVEL, for each of our services that writes some", () => {
    expect(holders("LIBREDI_LOG_LEVEL")).toEqual([
      "api",
      "connectors",
      "mcp",
      "translator",
      "worker",
    ]);
    for (const name of holders("LIBREDI_LOG_LEVEL")) {
      expect(compose.services[name]?.environment?.["LOG_LEVEL"], name).toMatch(
        /^\$\{LIBREDI_LOG_LEVEL:-info\}$/,
      );
    }
  });
});

describe("the secrets of compose.yaml", () => {
  // The two others read `environment` only: a whole .env given to a service would pass them by.
  it.each(services)("%s gets its settings by name, never a whole file of them", (_, service) => {
    expect(service.env_file).toBeUndefined();
    expect(service.secrets).toBeUndefined();
  });

  it("gives the password of the database's owner to PostgreSQL and migrate only", () => {
    expect(holders("POSTGRES_PASSWORD")).toEqual(["migrate", "postgres"]);
  });

  it("gives the private sealing keys to the connectors only: the api has the public one", () => {
    expect(holders("LIBREDI_SEAL_PRIVATE_KEYS")).toEqual(["connectors"]);
    expect(holders("LIBREDI_SEAL_PUBLIC_KEY")).toContain("api");
  });
});

describe("the images pulled from a registry", () => {
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter((path) => path !== "");
  const dockerfiles = tracked.filter((path) => /(^|\/)[^/]*Dockerfile[^/]*$/.test(path));
  const DIGEST = /^\S+:[^\s@]+@sha256:[0-9a-f]{64}$/;

  it("has Dockerfiles to check", () => {
    expect(dockerfiles.length).toBeGreaterThan(5);
  });

  it.each(dockerfiles)("%s names its base images by tag and digest", (path) => {
    const text = readFileSync(join(root, path), "utf8");
    const stages = new Set<string>();
    for (const [, image = "", stage] of text.matchAll(
      /^FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/gim,
    )) {
      if (!stages.has(image) && image !== "scratch") expect(image, path).toMatch(DIGEST);
      if (stage !== undefined) stages.add(stage);
    }
  });

  it("names the images the stack runs as they are by tag and digest", () => {
    const images = services.flatMap(([, { image }]) => (image === undefined ? [] : [image]));
    expect(images.length).toBeGreaterThan(0);
    for (const image of images) expect(image).toMatch(DIGEST);
  });
});
