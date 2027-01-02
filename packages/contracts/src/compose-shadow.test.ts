import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

/*
 * compose.shadow.yaml puts an installation in shadow mode (#159, docs/pilot.md): the connectors
 * write what they would have sent into a folder, and the one network that reaches the Internet
 * from a service that sends anything becomes internal. The tests of the connectors check the rest
 * (services/connectors/internal/service/shadow_test.go).
 */

const read = (path: string) =>
  readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), "utf8");

interface Compose {
  networks: Record<string, { internal?: boolean } | null>;
  services: Record<
    string,
    {
      networks?: string[];
      environment?: Record<string, string>;
      volumes?: (string | { source: string; target: string; bind?: unknown })[];
    }
  >;
}
const compose = parse(read("compose.yaml"), { merge: true }) as Compose;
const overlay = parse(read("compose.shadow.yaml"), { merge: true }) as Compose;

describe("compose.shadow.yaml", () => {
  it("names the variable the connectors read, and mounts its folder", () => {
    const source = read("services/connectors/internal/service/shadow.go");
    const variable = /const ShadowVariable = "([A-Z_]+)"/.exec(source)?.[1] as string;
    const connectors = overlay.services["connectors"];
    const dir = connectors?.environment?.[variable];
    expect(dir).toMatch(/^\/[a-z/]+$/);
    expect(connectors?.volumes).toEqual([
      expect.objectContaining({
        target: dir,
        // Missing, it stops `docker compose up` instead of starting without the folder.
        source: expect.stringMatching(/^\$\{LIBREDI_SHADOW_PATH:\?.+\}$/),
        bind: { create_host_path: false },
      }),
    ]);
  });

  it("leaves the connectors no network that reaches the Internet", () => {
    const networks = compose.services["connectors"]?.networks ?? [];
    expect(networks.length).toBeGreaterThan(0);
    for (const name of networks) {
      const merged = { ...compose.networks[name], ...overlay.networks[name] };
      expect(merged.internal, `the network ${name}`).toBe(true);
    }
    // The overlay gives them no other one.
    expect(overlay.services["connectors"]?.networks).toBeUndefined();
  });

  it("tells the api, which the console asks (#806)", () => {
    const source = read("services/api/src/configuration/model.ts");
    const variable = /const SHADOW_VARIABLE = "([A-Z_]+)"/.exec(source)?.[1] as string;
    expect(overlay.services["api"]).toEqual({ environment: { [variable]: "on" } });
    expect(read("compose.yaml")).not.toContain(`${variable}:`);
  });

  it("changes nothing else, and is not on by default", () => {
    expect(Object.keys(overlay.services)).toEqual(["api", "connectors"]);
    expect(Object.keys(overlay.networks)).toEqual(["egress"]);
    expect(read("compose.yaml")).not.toContain("LIBREDI_SHADOW_DIR:");
  });
});
