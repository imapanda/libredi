import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

/*
 * compose.as2.yaml adds the AS2 gateway to compose.yaml (#168, docs/as2-gateway.md). Without it nothing
 * of AS2 runs; with it the gateway is behind a profile, is locked down like the other services, has no
 * way to the Internet and no port, and shares two folders with the connectors under the same user.
 */

const read = (path: string) =>
  readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), "utf8");

interface Service {
  profiles?: string[];
  image?: string;
  build?: unknown;
  user?: string;
  read_only?: boolean;
  tmpfs?: string[];
  cap_drop?: string[];
  security_opt?: string[];
  mem_limit?: string;
  memswap_limit?: string;
  cpus?: number;
  pids_limit?: number;
  stop_grace_period?: string;
  scale?: string;
  networks?: string[] | Record<string, { aliases?: string[] }>;
  environment?: Record<string, string>;
  logging?: { driver?: string; options?: Record<string, string> };
  ports?: unknown;
  volumes?: (string | { type: string; source: string; target: string; read_only?: boolean })[];
}
interface Compose {
  services: Record<string, Service>;
  networks: Record<string, { internal?: boolean } | null>;
  volumes?: Record<string, { driver_opts?: Record<string, string> }>;
}

const overlay = parse(read("compose.as2.yaml"), { merge: true }) as Compose;
const base = parse(read("compose.yaml"), { merge: true }) as Compose;
const added = Object.entries(overlay.services).filter(([name]) => !(name in base.services));
const gateway = overlay.services["as2-gateway"] as Service;
const targets = (service: Service | undefined) =>
  (service?.volumes ?? []).flatMap((v) => (typeof v === "string" ? [] : [v]));

describe("compose.as2.yaml", () => {
  it("is the only place where the stack says AS2", () => {
    const { connectors, proxy } = base.services;
    expect(Object.keys(connectors?.environment ?? {}).filter((k) => k.includes("AS2"))).toEqual([]);
    expect(JSON.stringify(proxy)).not.toContain("as2");
    expect(Object.keys(base.services).filter((name) => name.includes("as2"))).toEqual([]);
  });

  it("adds the gateway and its replicas behind the as2 profile, none of them by default", () => {
    expect(added.map(([name]) => name).sort()).toEqual(["as2-gateway", "as2-receiver"]);
    for (const [, service] of added) expect(service.profiles).toEqual(["as2"]);
    expect(overlay.services["as2-receiver"]?.scale).toMatch(/^\$\{LIBREDI_AS2_RECEIVERS:-0\}$/);
    // Two that send would send each message twice.
    expect(overlay.services["as2-receiver"]?.environment?.["AS2_SENDS"]).toBe("false");
    expect(gateway.scale).toBeUndefined();
    expect(gateway.environment?.["AS2_SENDS"]).toBeUndefined();
  });

  it.each(added)("locks %s down and bounds it", (_name, service) => {
    expect(service.read_only).toBe(true);
    expect(service.tmpfs).toEqual(["/tmp:noexec,nosuid,nodev"]); // the gateway keeps the keys there
    expect(service.cap_drop).toEqual(["ALL"]);
    expect(service.security_opt).toContain("no-new-privileges:true");
    expect(service.memswap_limit).toBe(service.mem_limit);
    expect(service.cpus).toBeGreaterThan(0);
    expect(service.logging?.options?.["max-size"]).toBeDefined();
    expect(service.ports).toBeUndefined();
  });

  it("gives the gateway the memory, the threads and the time its README asks for", () => {
    const mebibytes = (text: string | undefined) => Number(/(\d+)m/.exec(text ?? "")?.[1]);
    const byDefault = (text: string | undefined) => /:-([^}]+)\}/.exec(text ?? "")?.[1] ?? "";
    const heap = mebibytes(byDefault(gateway.environment?.["AS2_HEAP"]));
    const largest = Number(byDefault(gateway.environment?.["AS2_MAX_BYTES"])) / 2 ** 20;
    expect(heap).toBeGreaterThanOrEqual(64 + 10 * largest);
    expect(mebibytes(gateway.mem_limit)).toBeGreaterThanOrEqual(heap + 768);
    expect(gateway.pids_limit).toBeGreaterThanOrEqual(3 * 500 + 400); // 500 partners
    expect(Number.parseInt(gateway.stop_grace_period ?? "", 10)).toBeGreaterThanOrEqual(35);
    // The image and the README have the same defaults.
    const readme = read("infra/as2-gateway/README.md");
    expect(readme).toContain(
      `| \`AS2_MAX_BYTES\` | ${byDefault(gateway.environment?.["AS2_MAX_BYTES"])} |`,
    );
    expect(readme).toContain(
      `| \`AS2_HEAP\` | \`${byDefault(gateway.environment?.["AS2_HEAP"])}\` |`,
    );
  });

  it("gives a receipt for no file that the api would refuse for its size", () => {
    // One variable for both, and the same default: a partner never holds the proof of a file we lack.
    const limits = read("services/api/src/messages/partner-limits.ts");
    expect(limits).toMatch(/maxFileBytes: 50 \* 1024 \* 1024/);
    expect(gateway.environment?.["AS2_MAX_FILE_BYTES"]).toBe(
      `\${LIBREDI_PARTNER_MAX_FILE_BYTES:-${50 * 1024 * 1024}}`,
    );
    expect(base.services["api"]?.environment?.["LIBREDI_PARTNER_MAX_FILE_BYTES"]).toContain(
      "LIBREDI_PARTNER_MAX_FILE_BYTES",
    );
    expect(read("infra/as2-gateway/README.md")).toContain(
      `| \`AS2_MAX_FILE_BYTES\` | ${50 * 1024 * 1024} |`,
    );
  });

  it("gives the gateway no way out", () => {
    expect(overlay.networks["as2"]?.internal).toBe(true);
    for (const [, service] of added) expect(Object.keys(service.networks ?? {})).toEqual(["as2"]);
  });

  it("shares two folders with the connectors, under the same user", () => {
    const connectors = overlay.services["connectors"];
    const shared = ["/run/as2", connectors?.environment?.["LIBREDI_AS2_EXCHANGE_DIR"]];
    expect(connectors?.environment?.["LIBREDI_AS2_CONFIG_DIR"]).toBe("/run/as2");
    for (const service of [gateway, overlay.services["as2-receiver"], connectors]) {
      expect(targets(service).map((v) => v.target)).toEqual(shared);
    }
    // Only the connectors write the configuration, which is in memory and the user's alone.
    expect(targets(gateway)[0]?.read_only).toBe(true);
    expect(targets(connectors)[0]?.read_only).toBeUndefined();
    const options = overlay.volumes?.["as2-config"]?.driver_opts;
    expect(options?.["type"]).toBe("tmpfs");
    expect(options?.["o"]).toMatch(/mode=0700,uid=\$\{LIBREDI_UID:[^}]+\},gid=\$\{LIBREDI_GID:/);
    const numbers = (text: string | undefined) => text?.replaceAll(/:\?[^}]*/g, "");
    expect(numbers(gateway.user)).toBe(numbers(base.services["connectors"]?.user));
  });

  it("has both proxies pass the two paths to the gateway", () => {
    for (const name of ["proxy", "proxy-tls"]) {
      const proxy = overlay.services[name];
      expect(proxy?.networks).toEqual(["as2"]);
      expect(proxy?.volumes).toEqual(["./infra/caddy/as2.caddy:/etc/caddy/as2.caddy:ro"]);
      expect(proxy?.environment?.["LIBREDI_PROXY_EXTRA_ROUTES"]).toBe(
        "import /etc/caddy/as2.caddy",
      );
      expect(proxy?.environment).toHaveProperty("LIBREDI_AS2_MAX_BODY"); // as2.caddy reads it
    }
    // Empty without the overlay, and then the proxy reads the file as if the line were not there.
    expect(read("infra/caddy/routes.caddy")).toMatch(/^\t\t\{\$LIBREDI_PROXY_EXTRA_ROUTES\}$/m);
    expect(JSON.stringify(base)).not.toContain("LIBREDI_PROXY_EXTRA_ROUTES");
    const routes = read("infra/caddy/as2.caddy");
    expect(routes).toMatch(/handle \/as2\/receipts \{[^#]*import as2 as2-gateway 10081/);
    expect(routes).toMatch(/handle \/as2 \{[^#]*import as2 as2-messages 10080/);
    for (const [name, service] of added) {
      const networks = service.networks as Record<string, { aliases?: string[] }>;
      expect(networks["as2"]?.aliases, name).toEqual(["as2-messages"]);
    }
  });
});
