import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { answerTimeoutMs, DEFAULT_PLACES, PLACE_VARIABLES } from "./admission.ts";
import { MCP_CALLS_PER_MINUTE } from "./audit/mcp.ts";
import {
  DEFAULT_DATABASE_CONNECTIONS,
  DEFAULT_LIMITS,
  LIMIT_VARIABLES,
  SLOW_ROUTE_TIMEOUT_MS,
} from "./limits.ts";
import { INTAKE_LIMIT_BYTES } from "./messages/intake.ts";
import { DEFAULT_PARTNER_LIMITS } from "./messages/partner-limits.ts";
import {
  CONCURRENT_UPLOADS,
  CONCURRENT_UPLOADS_PER_TOKEN,
  UPLOADS_PER_MINUTE,
} from "./messages/routes.ts";
import { RUNS_PER_MINUTE } from "./samples/routes.ts";

/*
 * The limits that docs/operations.md and docs/threat-model.md give are those of the code: an
 * operator sizes an installation with the first, and the founder decides what to expose with the
 * second.
 */

const page = (name: string) =>
  readFileSync(new URL(`../../../docs/${name}`, import.meta.url), "utf8");
const operations = page("operations.md");
const threats = page("threat-model.md");
const MIB = 1024 * 1024;

/** The default that the table of docs/operations.md gives for a setting. */
const documented = (setting: string) =>
  new RegExp(`^\\| \`${setting}\` \\| ([^|]+) \\|`, "m").exec(operations)?.[1]?.replaceAll("`", "");

describe("the defaults of docs/operations.md", () => {
  it.each(Object.entries(LIMIT_VARIABLES))("gives the one of %s", (variable, limit) => {
    expect(documented(variable)).toBe(String(DEFAULT_LIMITS[limit]));
  });

  it.each(Object.entries(PLACE_VARIABLES))("gives the one of %s", (variable, place) => {
    expect(documented(variable)).toBe(String(DEFAULT_PLACES[place]));
  });

  it("gives how long a request may hold its place", () => {
    expect(answerTimeoutMs(DEFAULT_LIMITS)).toBe((5 * 60 + 30) * 1000);
    expect(operations.replace(/\s+/g, " ")).toContain(
      "any answer that is not over 5 min 30 s after",
    );
  });

  it("gives the connections of a replica", () => {
    expect(documented("LIBREDI_API_DATABASE_CONNECTIONS")).toBe(
      String(DEFAULT_DATABASE_CONNECTIONS),
    );
  });

  it("gives what a partner may send", () => {
    const { maxFileBytes, filesPerMinute, filesPerDay, bytesPerDay } = DEFAULT_PARTNER_LIMITS;
    expect(documented("LIBREDI_PARTNER_MAX_FILE_BYTES")).toBe(`${maxFileBytes / MIB} MiB`);
    expect(documented("LIBREDI_PARTNER_FILES_PER_MINUTE")).toBe(String(filesPerMinute));
    expect(documented("LIBREDI_PARTNER_FILES_PER_DAY")).toBe(String(filesPerDay));
    expect(documented("LIBREDI_PARTNER_BYTES_PER_DAY")).toBe(`${bytesPerDay / MIB / 1024} GiB`);
  });
});

describe("the limits of docs/threat-model.md", () => {
  it.each([
    `a size limit on uploads (${INTAKE_LIMIT_BYTES / MIB} MiB)`,
    `${DEFAULT_LIMITS.routeTimeoutMs / 1000} s per route (${SLOW_ROUTE_TIMEOUT_MS / 1000} s for a promotion`,
    `uploads ${UPLOADS_PER_MINUTE} a minute per token and ${CONCURRENT_UPLOADS} at once per replica, ${CONCURRENT_UPLOADS_PER_TOKEN} of them per token`,
    `mapping runs ${RUNS_PER_MINUTE} a minute per token`,
    `a replica handles ${DEFAULT_PLACES.intake} files that come in, ${DEFAULT_PLACES.files} files sent and ${DEFAULT_PLACES.console} other requests at once`,
    `${MCP_CALLS_PER_MINUTE} requests of the MCP server to the api a minute per token`,
  ])("has %s", (sentence) => {
    expect(threats).toContain(sentence);
  });
});
