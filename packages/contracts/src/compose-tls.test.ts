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
  user?: string;
  tmpfs?: string[];
  read_only?: boolean;
  cap_drop?: string[];
  security_opt?: string[];
  depends_on?: Record<string, { condition: string }>;
  healthcheck?: { test?: string[] };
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

  it("publishes an SFTP gateway that bans failed logins and caps connections (#464)", () => {
    const env = (compose.services["sftp-gateway"] as Service).environment ?? {};
    expect(env["SFTPGO_COMMON__DEFENDER__ENABLED"]).toBe("true");
    expect(env["SFTPGO_COMMON__DEFENDER__THRESHOLD"]).toBe("${LIBREDI_SFTP_BAN_SCORE:-10}");
    expect(env["SFTPGO_COMMON__MAX_PER_HOST_CONNECTIONS"]).toBe(
      "${LIBREDI_SFTP_CONNECTIONS_PER_ADDRESS:-20}",
    );
    expect(env["SFTPGO_COMMON__MAX_TOTAL_CONNECTIONS"]).toBe("${LIBREDI_SFTP_CONNECTIONS:-200}");
    // The numbers that docs/sftp-gateway.md and docs/threat-model.md state.
    expect(env["SFTPGO_COMMON__DEFENDER__SCORE_INVALID"]).toBe("3");
    expect(env["SFTPGO_COMMON__DEFENDER__SCORE_VALID"]).toBe("1");
    expect(env["SFTPGO_COMMON__DEFENDER__SCORE_LIMIT_EXCEEDED"]).toBe("1");
    expect(env["SFTPGO_COMMON__DEFENDER__OBSERVATION_TIME"]).toBe("10");
    expect(env["SFTPGO_COMMON__DEFENDER__BAN_TIME"]).toBe("${LIBREDI_SFTP_BAN_MINUTES:-30}");
    expect(env["SFTPGO_COMMON__IDLE_TIMEOUT"]).toBe("5");
    expect(env["SFTPGO_COMMON__RATE_LIMITERS__0__AVERAGE"]).toBe("10");
    expect(env["SFTPGO_COMMON__RATE_LIMITERS__0__PERIOD"]).toBe("1000");
    expect(env["SFTPGO_COMMON__RATE_LIMITERS__0__BURST"]).toBe("20");
    expect(env["SFTPGO_COMMON__RATE_LIMITERS__0__TYPE"]).toBe("2");
    expect(env["SFTPGO_COMMON__RATE_LIMITERS__0__PROTOCOLS"]).toBe("SSH");
    expect(env["SFTPGO_COMMON__RATE_LIMITERS__0__GENERATE_DEFENDER_EVENTS"]).toBe("true");
    // Keys only unless the operator says otherwise: no password to guess.
    expect(env["SFTPGO_SFTPD__PASSWORD_AUTHENTICATION"]).toBe(
      "${LIBREDI_SFTP_PASSWORD_LOGIN:-false}",
    );
    expect(env["SFTPGO_SFTPD__KEYBOARD_INTERACTIVE_AUTHENTICATION"]).toBe("false");
  });

  it("serves no page of the SFTP gateway that gives its administrator's account away (#611)", () => {
    const env = (compose.services["sftp-gateway"] as Service).environment ?? {};
    // While no administrator exists, the setup page of the web admin makes one of whoever posts it.
    expect(env["SFTPGO_HTTPD__BINDINGS__0__ENABLE_WEB_ADMIN"]).toBe("false");
    expect(env["SFTPGO_HTTPD__BINDINGS__0__ENABLE_WEB_CLIENT"]).toBe("false");
    expect(env["SFTPGO_HTTPD__BINDINGS__0__RENDER_OPENAPI"]).toBe("false");
    // The image's own default administrator has a known password.
    expect(env["SFTPGO_DATA_PROVIDER__CREATE_DEFAULT_ADMIN"]).toBe("false");
    // One listener: a second binding would have SFTPGo's defaults, its web admin on.
    expect(Object.keys(env).filter((name) => /^SFTPGO_HTTPD__BINDINGS__[1-9]/.test(name))).toEqual(
      [],
    );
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

  it("mounts the routes and the server options that the plain proxy mounts, so that both route and limit the same way", () => {
    for (const file of ["routes.caddy", "server.caddy"]) {
      expect(tls.volumes).toContain(`./infra/caddy/${file}:/etc/caddy/${file}:ro`);
      expect(plain.volumes).toContain(`./infra/caddy/${file}:/etc/caddy/${file}:ro`);
    }
  });

  it("gives both proxies the same limits, from .env (#396)", () => {
    const limits = Object.keys(plain.environment ?? {}).filter((name) =>
      name.startsWith("LIBREDI_PROXY_"),
    );
    expect(limits.length).toBeGreaterThan(0);
    for (const name of limits) {
      expect(tls.environment?.[name]).toBe(plain.environment?.[name]);
    }
  });

  it("waits for the services it routes to, as the plain proxy does", () => {
    expect(Object.keys(plain.depends_on ?? {}).sort()).toEqual(["api", "mcp", "web"]);
    expect(tls.depends_on).toEqual(plain.depends_on);
    for (const upstream of ["api", "mcp", "web"]) {
      expect(text("infra/caddy/routes.caddy")).toMatch(
        new RegExp(`import upstream ${upstream}\\n`),
      );
    }
  });
});

describe("the Caddyfiles", () => {
  const routes = text("infra/caddy/routes.caddy");
  const plainFile = text("infra/caddy/Caddyfile");
  const tlsFile = text("infra/caddy/Caddyfile.tls");
  const server = text("infra/caddy/server.caddy");
  const globalOf = (file: string) => /^\{\n([\s\S]*?)^\}/m.exec(file)?.[1] ?? "";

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
    expect(server).toMatch(/^protocols h1 h2$/m);
  });

  it("share the options of their servers: timeouts for slow clients, a size for headers (#396)", () => {
    for (const file of [plainFile, tlsFile]) {
      expect(globalOf(file)).toMatch(/^\tservers \{\n(\t\t#.*\n)*\t\timport server\.caddy$/m);
      expect(globalOf(file)).toContain("order rate_limit before basic_auth");
    }
    for (const timeout of ["read_header", "read_body", "write", "idle"]) {
      expect(server).toMatch(
        new RegExp(`^\\t${timeout} \\{\\$LIBREDI_PROXY_[A-Z_]+:\\w+\\}$`, "m"),
      );
    }
    expect(server).toMatch(/^max_header_size /m);
  });

  it("believe X-Forwarded-For only on the plain proxy, read from the right", () => {
    expect(globalOf(plainFile)).toContain("trusted_proxies_strict");
    expect(tlsFile).not.toMatch(/trusted_proxies/);
    // The services behind count by the address the proxy found, and by nothing a client wrote.
    const told = /^\t\theader_up .*$/gm;
    for (const way of ["upstream", "as2"]) {
      const snippet =
        new RegExp(`^\\(${way}\\) \\{\\n([\\s\\S]*?)^\\}`, "m").exec(routes)?.[1] ?? "";
      expect(snippet.match(told), way).toEqual([
        "\t\theader_up X-Forwarded-For {client_ip}",
        "\t\theader_up -X-Forwarded-Host",
        "\t\theader_up -X-Forwarded-Proto",
      ]);
    }
    expect(routes.match(/^\s*reverse_proxy /gm)).toHaveLength(2);
  });

  it("limit requests per client address, never per token, and keep no metric per address", () => {
    const limit = /^\trate_limit \{\n([\s\S]*?)^\t\}/m.exec(routes)?.[1] ?? "";
    // What programs call, and all the rest: each request is in one of the two zones.
    const zones = [...limit.matchAll(/^\t\tzone (\w+) \{\n([\s\S]*?)^\t\t\}/gm)];
    expect(zones.map((zone) => zone[1])).toEqual(["per_address", "console_per_address"]);
    const paths = zones.map((zone) => /^\t{4}((?:not )?path .*)$/m.exec(zone[2] ?? "")?.[1]);
    expect(paths[1]).toBe(`not ${paths[0]}`);
    // Every route but the console's, those that compose.as2.yaml adds included, counts with the api,
    // and has no error page for a browser.
    const counted = (paths[0] ?? "").split(" ").slice(1);
    const routed = [
      ...`${routes}\n${text("infra/caddy/as2.caddy")}`.matchAll(
        /^\t*handle(?:_path)? (\/\S+) \{$/gm,
      ),
    ]
      .map((route) => route[1] ?? "")
      .filter((path) => path !== "/healthz");
    expect(routed).toEqual(["/api/*", "/mcp/*", "/as2/receipts", "/as2"]);
    for (const path of routed) {
      expect(
        counted.some((c) => c === path || (c.endsWith("/*") && path.startsWith(c.slice(0, -1)))),
        path,
      ).toBe(true);
    }
    expect(/@page \{[^}]*?\n\t{3}not (path .*)\n/.exec(routes)?.[1]).toBe(paths[0]);
    for (const [, name, zone] of zones) {
      expect(zone, name).toMatch(/^\t\t\tkey \{client_ip\}$/m);
      expect(zone, name).toMatch(/^\t\t\tipv6_prefix 56$/m);
    }
    expect(limit).toContain("disable_metrics");
    // A header anyone can make up would be a new counter, in memory, for each made-up value.
    expect(limit).not.toMatch(/key .*header/i);
    expect(text("infra/caddy/main.go")).toContain('_ "github.com/mholt/caddy-ratelimit"');
  });

  it("limit the connections open at once, and those of an address where it is the client's own", () => {
    const connections = (file: string) =>
      /^\t\tlistener_wrappers \{\n\t\t\tconnection_limit \{\n([\s\S]*?)^\t\t\t\}\n(\t\t\ttls\n)?\t\t\}/m.exec(
        globalOf(file),
      );
    const total = "\t\t\t\ttotal {$LIBREDI_PROXY_CONNECTIONS:2000}\n";
    // A front opens the connections of every client from one address.
    expect(connections(plainFile)?.[1]).toBe(total);
    // Counted before TLS, which takes most of the memory of a connection.
    const [, limits, tls] = connections(tlsFile) ?? [];
    expect(limits).toBe(
      `\t\t\t\tper_address {$LIBREDI_PROXY_CONNECTIONS_PER_ADDRESS:200}\n${total}`,
    );
    expect(tls).toBe("\t\t\ttls\n");
    // Port 80 of the tls profile too: the server that Caddy makes by itself for it has no options.
    expect(tlsFile).toMatch(/^http:\/\/\{\$LIBREDI_DOMAIN:localhost\} \{$/m);
    expect(text("infra/caddy/main.go")).toContain(
      '_ "github.com/imapanda/libredi/infra/caddy/connlimit"',
    );
    expect(plain.environment?.["LIBREDI_PROXY_CONNECTIONS"]).toBe(
      "${LIBREDI_PROXY_CONNECTIONS:-2000}",
    );
  });

  it("log each request without its headers nor its query, the same way in both", () => {
    const filter = /^\tlog \{\n([\s\S]*?)^\t\}/m;
    const plainLog = filter.exec(globalOf(plainFile))?.[1] ?? "";
    // The global logger: what the proxy writes of a request in its errors is filtered too.
    expect(filter.exec(globalOf(tlsFile))?.[1]).toBe(plainLog);
    for (const field of ["request>headers", "resp_headers", "request>tls"]) {
      expect(plainLog).toMatch(new RegExp(`^\\t\\t\\t${field} delete$`, "m"));
    }
    expect(plainLog).toContain('\t\t\trequest>uri regexp `^([^?]{0,512}).*$` "$1"\n');
    expect(plainLog).toContain('\t\t\trequest>host regexp `^(.{0,253}).*$` "$1"\n');
    expect(`${plainFile}${tlsFile}${routes}`).not.toContain("log_credentials");
    // Every site of both proxies logs, and limits: a scan that is refused or redirected leaves its
    // lines, and counts. The health checks do not fill the log.
    expect(routes).toMatch(/^\(every-request\) \{\n(\t#.*\n)*\tlog$/m);
    expect(routes).toMatch(/^\(libredi\) \{\n\timport every-request$/m);
    const sites = [
      ...`${plainFile}\n${tlsFile}`.matchAll(/^(\S.*) \{\n((?:\t.*\n|\n)*)\}/gm),
    ].filter(([, name]) => name !== "http://127.0.0.1:8081");
    expect(sites.map(([, name]) => name).sort()).toEqual([
      ":80",
      "http://, https://",
      "http://{$LIBREDI_DOMAIN:localhost}",
      "{$LIBREDI_DOMAIN:localhost}",
    ]);
    for (const [, name, body] of sites) {
      expect(body, name).toMatch(/^\timport (libredi|every-request)$/m);
    }
    expect(routes).toMatch(/handle \/healthz \{\n\t\t\tlog_skip$/m);
  });

  it("keep the refusals of the limit apart in the log, and bound them, the same way in both", () => {
    const refusals = /^\tlog refusals \{\n([\s\S]*?)^\t\}/m;
    const plainLog = refusals.exec(globalOf(plainFile))?.[1] ?? "";
    expect(plainLog).toContain("\t\tinclude http.handlers.rate_limit\n");
    expect(plainLog).toMatch(/interval 10s\n\t*first 20\n\t*thereafter 1000000\n/);
    expect(refusals.exec(globalOf(tlsFile))?.[1]).toBe(plainLog);
    for (const file of [plainFile, tlsFile]) {
      expect(globalOf(file)).toMatch(/^\tlog \{\n\t\texclude http\.handlers\.rate_limit$/m);
    }
    expect(routes).toMatch(
      /@counted expression \{err\.status_code\} == 429\n\t\tlog_skip @counted$/m,
    );
  });

  it("send HTTP to HTTPS for the domain only, and answer no other name on either port", () => {
    expect(tlsFile).toMatch(
      /^http:\/\/\{\$LIBREDI_DOMAIN:localhost\} \{\n\timport every-request\n\timport security-headers\n\tredir https:\/\/\{\$LIBREDI_DOMAIN:localhost\}\{uri\} 308\n\}$/m,
    );
    expect(tlsFile).toMatch(
      /^http:\/\/, https:\/\/ \{\n\timport every-request\n\timport security-headers\n\trespond "Unknown host" 421\n\}$/m,
    );
  });

  it("answer the health check on a listener of their own, whatever host names they answer to (#716)", () => {
    for (const [file, service] of [
      [plainFile, plain],
      [tlsFile, tls],
    ] as const) {
      expect(file).toMatch(
        /^http:\/\/127\.0\.0\.1:8081 \{\n\tbind 127\.0\.0\.1\n\trespond \/healthz "ok" 200\n\}$/m,
      );
      expect(service.healthcheck?.test).toContain("http://127.0.0.1:8081/healthz");
    }
  });

  it("have no admin endpoint, and keep no copy of the configuration", () => {
    for (const file of [plainFile, tlsFile]) {
      expect(globalOf(file)).toMatch(/^\tadmin off$/m);
      expect(globalOf(file)).toMatch(/^\tpersist_config off$/m);
    }
  });

  it("give the folders in memory of the plain proxy to its user, or it cannot write them (#737)", () => {
    const [uid, gid] = String(plain.user).split(":");
    expect(plain.tmpfs?.length).toBe(2);
    for (const mount of plain.tmpfs ?? []) {
      expect(mount.split(":")[1]?.split(",")).toEqual(
        expect.arrayContaining([`uid=${uid}`, `gid=${gid}`, "mode=0700"]),
      );
    }
  });

  it("take the options of the operator inside the global block, where Caddy allows them", () => {
    expect(globalOf(tlsFile)).toContain("import tls-extra.caddy");
  });

  it("send HSTS over HTTPS only, and never for localhost, where it would reach every local server (#396)", () => {
    expect(routes).not.toMatch(/Strict-Transport-Security/i);
    expect(plainFile).not.toMatch(/Strict-Transport-Security/i);
    expect(tlsFile).toContain("@hsts not host localhost");
    expect(tlsFile).toContain(
      'header @hsts Strict-Transport-Security "max-age={$LIBREDI_HSTS_MAX_AGE:31536000}"',
    );
    expect(tlsFile).not.toMatch(/^[^#\n]*(includeSubDomains|preload)/m);
    expect(tls.environment?.["LIBREDI_HSTS_MAX_AGE"]).toBe("${LIBREDI_HSTS_MAX_AGE:-31536000}");
  });

  it("have a default file of options that does nothing", () => {
    const extra = text("infra/caddy/tls-extra.default.caddy");
    const directives = extra
      .split("\n")
      .filter((line) => line.trim() !== "" && !line.trim().startsWith("#"));
    expect(directives).toEqual([]);
  });
});
