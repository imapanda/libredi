import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse, type ScalarTag } from "yaml";

/*
 * compose.images.yaml runs the published images of a release instead of building them
 * (scripts/install.sh). Each service of compose.yaml that is built must get, there, the image that
 * .github/workflows/images.yml publishes from the same Dockerfile, and nothing else: a service of
 * the overlay that compose.yaml does not have would start on its own, with no configuration.
 */

const RESET = Symbol("!reset");
const reset: ScalarTag = { tag: "!reset", resolve: () => RESET };

function text(path: string): string {
  return readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), "utf8");
}

function read(path: string, customTags: ScalarTag[] = []): unknown {
  return parse(text(path), { merge: true, customTags });
}

type Build = string | { context?: string; dockerfile?: string } | undefined;
const compose = read("compose.yaml") as { services: Record<string, { build?: Build }> };
const overlay = read("compose.images.yaml", [reset]) as {
  services: Record<string, { build?: unknown; image?: string }>;
};
const checked = /^release_images="(.*)"$/m.exec(text("scripts/install.sh"))?.[1]?.split(" ") ?? [];
const workflow = read(".github/workflows/images.yml") as {
  jobs: { publish: { strategy: { matrix: { image: string[] } } } };
};

/** The image that images.yml builds from the Dockerfile of a service (build-image.sh). */
function published(build: Build): string {
  const context = typeof build === "string" ? build : (build?.context ?? ".");
  const dockerfile = typeof build === "string" ? undefined : build?.dockerfile;
  const service = /^services\/([a-z-]+)\/Dockerfile$/.exec(dockerfile ?? "");
  if (context === "." && service !== null) return service[1] as string;
  const own: Record<string, string> = {
    "./services/connectors": "connectors",
    "./infra/postgres": "postgres",
    "./infra/caddy": "proxy",
  };
  const image = own[context];
  if (image === undefined) throw new Error(`no published image is built from ${context}`);
  return image;
}

const built = Object.entries(compose.services).filter(([, service]) => service.build !== undefined);

describe("compose.images.yaml", () => {
  it("has a service of compose.yaml in it", () => {
    expect(built.map(([name]) => name)).toContain("api");
  });

  it.each(built)("runs the published image of %s instead of building it", (name, service) => {
    const image = published(service.build);
    expect(workflow.jobs.publish.strategy.matrix.image).toContain(image);
    expect(overlay.services[name]?.build).toBe(RESET);
    expect(overlay.services[name]?.image).toBe(
      `ghcr.io/imapanda/libredi-${image}:\${LIBREDI_VERSION:?LIBREDI_VERSION is missing from .env}\${LIBREDI_DIGEST_${image.toUpperCase()}:-}`,
    );
    // install.sh checks the signature of that image, and writes its digest to .env.
    expect(checked).toContain(image);
  });

  it("has no service that compose.yaml does not build", () => {
    const names = new Set(built.map(([name]) => name));
    expect(Object.keys(overlay.services).filter((name) => !names.has(name))).toEqual([]);
  });
});
