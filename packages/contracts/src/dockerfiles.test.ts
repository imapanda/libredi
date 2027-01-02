import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/*
 * The image of a service is built from the folders its Dockerfile copies, not from the repository: a
 * package added to its dependencies and not copied breaks the build, which only the jobs that build
 * images see. Each service that is bundled copies every package it depends on, directly or not.
 */

const root = fileURLToPath(new URL("../../../", import.meta.url));
const read = (path: string) => readFileSync(`${root}${path}`, "utf8");

/** The workspace packages a folder depends on to run, and those they depend on. */
function packagesOf(folder: string, seen = new Set<string>()): Set<string> {
  const { dependencies = {} } = JSON.parse(read(`${folder}/package.json`)) as {
    dependencies?: Record<string, string>;
  };
  for (const [name, version] of Object.entries(dependencies)) {
    if (!version.startsWith("workspace:")) continue;
    const short = name.replace("@libredi/", "");
    const dependency = existsSync(`${root}packages/${short}/package.json`)
      ? `packages/${short}`
      : `services/${short}`;
    if (seen.has(dependency)) continue;
    seen.add(dependency);
    packagesOf(dependency, seen);
  }
  return seen;
}

const services = readdirSync(`${root}services`).filter(
  (name) =>
    existsSync(`${root}services/${name}/Dockerfile`) &&
    existsSync(`${root}services/${name}/package.json`) &&
    read(`services/${name}/Dockerfile`).includes("pnpm"),
);

describe("the Dockerfile of a service", () => {
  it("is looked at for each service of the workspace", () => {
    expect(services).toEqual(expect.arrayContaining(["api", "translator", "web", "worker"]));
  });

  it.each(services)("copies every package that services/%s depends on", (service) => {
    const copied = read(`services/${service}/Dockerfile`)
      .split("\n")
      .filter((line) => line.startsWith("COPY ") && !line.includes("--from"))
      .flatMap((line) => line.split(/\s+/).slice(1, -1));
    const missing = [...packagesOf(`services/${service}`)].flatMap((folder) =>
      [`${folder}/package.json`, folder].filter((path) => !copied.includes(path)),
    );
    expect(missing).toEqual([]);
  });
});
