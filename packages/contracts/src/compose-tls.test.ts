// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the strings are Compose variables, not templates
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

/*
 * The TLS profile of compose.yaml: it is off by default, publishes nothing outside the machine until
 * the operator says where, keeps its certificates, and answers to one host name. The Caddyfiles are
 * checked by Caddy itself in scripts/smoke-compose.sh; these tests check what must not change.
 */

interface Service {
  image?: string;
  build?: string;
  profiles?: string[];
  ports?: string[];
  environment?: Record<string, string>;
  volumes?: string[];
  read_only?: boolean;
  cap_drop?: string[];
  security_opt?: string[];
  depends_on?: Record<string, { condition: string }>;
}

const root = (path: string) => fileURLToPath(new URL(`../../../${path}`, import.meta.url));
const text = (path: string) => readFileSync(root(path), "utf8");
const compose = parse(text("compose.yaml"), { merge: true }) as {
  services: Record<string, Service>;
  volumes: Record<string, unknown>;
};
const tls = compose.services["proxy-tls"] as Service;
const plain = compose.services["proxy"] as Service;

describe("the tls profile of compose.yaml", () => {
  it("is a service of the profile tls and of no other, so the stack does not start it on its own", () => {
    expect(tls.profiles).toEqual(["tls"]);
    expect(plain.profiles).toBeUndefined();
  });

  it("leaves the plain proxy the only service that publishes a port when the profile is off", () => {
    const published = Object.entries(compose.services)
      .filter(([, service]) => service.profiles === undefined && service.ports !== undefined)
      .map(([name, service]) => [name, service.ports]);
    expect(published).toEqual([["proxy", ["127.0.0.1:${LIBREDI_PORT:-8080}:80"]]]);
  });

  it("publishes the TCP ports 80 and 443 only, on an address that is the machine itself until the operator sets it", () => {
    expect(tls.ports).toEqual([
      "${LIBREDI_TLS_BIND:-127.0.0.1}:80:80",
      "${LIBREDI_TLS_BIND:-127.0.0.1}:443:443",
    ]);
    expect(text(".env.example")).toMatch(/^LIBREDI_TLS_BIND=127\.0\.0\.1$/m);
  });

  it("publishes the SFTP gateway on the machine itself too, until the operator says otherwise", () => {
    const sftp = compose.services["sftp-gateway"] as Service;
    expect(sftp.profiles).toEqual(["sftp"]);
    expect(sftp.ports).toEqual(["${LIBREDI_SFTP_BIND:-127.0.0.1}:${LIBREDI_SFTP_PORT:-2022}:2022"]);
    expect(text(".env.example")).toMatch(/^LIBREDI_SFTP_BIND=127\.0\.0\.1$/m);
  });

  it("answers to the domain it has a certificate for, and to no other name", () => {
    expect(tls.environment?.["LIBREDI_DOMAIN"]).toBe("${LIBREDI_DOMAIN:-localhost}");
    expect(tls.environment?.["LIBREDI_HOSTS"]).toBe(tls.environment?.["LIBREDI_DOMAIN"]);
  });

  it("keeps its certificates in a volume, so that a restart does not ask the authority again", () => {
    expect(tls.volumes).toContain("caddy-data:/data");
    expect(Object.keys(compose.volumes)).toContain("caddy-data");
  });

  it("is built as the plain proxy is, from Caddy's sources, with the same hardening", () => {
    // Not an image of Docker Hub: the proxy faces the network, so it is the image that the CI scans
    // for fixable vulnerabilities (scripts/scan-image.sh proxy).
    expect(tls.image).toBeUndefined();
    expect(plain.image).toBeUndefined();
    expect(tls.build).toBe("./infra/caddy");
    expect(plain.build).toBe("./infra/caddy");
    for (const service of [tls, plain]) {
      expect(service.read_only).toBe(true);
      expect(service.cap_drop).toEqual(["ALL"]);
      expect(service.security_opt).toEqual(["no-new-privileges:true"]);
    }
  });

  it("mounts the routes that the plain proxy mounts, so that both route the same way", () => {
    expect(tls.volumes).toContain("./infra/caddy/routes.caddy:/etc/caddy/routes.caddy:ro");
    expect(plain.volumes).toContain("./infra/caddy/routes.caddy:/etc/caddy/routes.caddy:ro");
  });

  it("waits for the services it routes to, as the plain proxy does", () => {
    expect(Object.keys(plain.depends_on ?? {}).sort()).toEqual(["api", "mcp", "web"]);
    expect(tls.depends_on).toEqual(plain.depends_on);
    for (const upstream of ["api", "mcp", "web"]) {
      expect(text("infra/caddy/routes.caddy")).toMatch(new RegExp(`name ${upstream}\\n`));
    }
  });
});

describe("the Caddyfiles", () => {
  const routes = text("infra/caddy/routes.caddy");
  const plainFile = text("infra/caddy/Caddyfile");
  const tlsFile = text("infra/caddy/Caddyfile.tls");

  it("share one definition of what is routed, and the host allow-list that goes with it", () => {
    expect(routes).toMatch(/^\(libredi\) \{/m);
    expect(routes).toContain("@allowed host {$LIBREDI_HOSTS:localhost 127.0.0.1}");
    expect(routes).toContain('respond "Unknown host" 421');
    for (const file of [plainFile, tlsFile]) {
      expect(file).toContain("import routes.caddy");
      expect(file).toContain("import libredi");
    }
  });

  it("keep the plain proxy on plain HTTP, and let the tls one get a certificate", () => {
    expect(plainFile).toMatch(/auto_https off/);
    expect(plainFile).toMatch(/^:80 \{/m);
    expect(tlsFile).not.toMatch(/auto_https/);
    expect(tlsFile).toContain("{$LIBREDI_DOMAIN:localhost} {");
    expect(tlsFile).toMatch(/protocols h1 h2/);
  });

  it("have no admin endpoint", () => {
    expect(plainFile).toMatch(/^\tadmin off$/m);
    expect(tlsFile).toMatch(/^\tadmin off$/m);
  });

  it("take the options of the operator inside the global block, where Caddy allows them", () => {
    const global = /^\{\n([\s\S]*?)^\}/m.exec(tlsFile)?.[1] ?? "";
    expect(global).toContain("import tls-extra.caddy");
  });

  it("do not send HSTS by default: a browser keeps it for months, and for localhost it would reach every local server", () => {
    expect(routes).not.toMatch(/Strict-Transport-Security/i);
    expect(tlsFile).not.toMatch(/^[^#\n]*Strict-Transport-Security/im);
  });

  it("have a default file of options that does nothing", () => {
    const extra = text("infra/caddy/tls-extra.default.caddy");
    const directives = extra
      .split("\n")
      .filter((line) => line.trim() !== "" && !line.trim().startsWith("#"));
    expect(directives).toEqual([]);
  });
});
