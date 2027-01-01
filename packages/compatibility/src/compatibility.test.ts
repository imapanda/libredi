import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { corpusRegistryFolder } from "@libredi/cli/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { acceptedBreaks, type Break, noLongerBreaks, notAccepted, problemsOf } from "./accepted.ts";
import { baseline, commitBefore, ROOT, snapshot, workingTree } from "./baseline.ts";
import { CONNECTORS_FILES, connectorsCopy } from "./connectors.ts";
import { compareContracts } from "./contracts.ts";
import programs from "./generated/programs.json" with { type: "json" };
import { installationBreaks } from "./installation.ts";
import { comparePrograms, type Programs, programsOf } from "./programs.ts";
import { exampleBreaks, flowBreaks, flowsOf, mappingBreaks, sampleBreaks } from "./release.ts";
import { compareSurfaces } from "./surfaces.ts";

/*
 * What the last release promised, against this checkout. A test that fails lists what would break for
 * the people who use that release, each line as accepted-breaks.yaml takes it: make the change
 * compatible, or accept the break there, with its reason and the note that tells the users what to do
 * (README.md, "When a test fails").
 */

const now = workingTree();
/** What each test found, for the last one. */
const found: (readonly (Break | string)[])[] = [];

/** Keeps what breaks for the last test, and gives what nobody accepted. */
function unexpected(breaks: readonly (Break | string)[]): string[] {
  found.push(breaks);
  return notAccepted(breaks);
}

describe(`what ${baseline.release} promised still holds`, () => {
  let release: ReturnType<typeof snapshot>;
  let registries: Awaited<ReturnType<typeof corpusRegistryFolder>>;
  let work: string;

  beforeAll(async () => {
    release = snapshot(baseline.release, baseline.commit);
    registries = await corpusRegistryFolder();
    work = await mkdtemp(join(tmpdir(), "libredi-compatibility-"));
  });
  afterAll(async () => {
    release?.remove();
    await registries?.remove();
    if (work !== undefined) await rm(work, { recursive: true, force: true });
  });

  it("in the api, the schemas of the files, the jobs and the alerts", () => {
    expect(unexpected(compareContracts(release, now))).toEqual([]);
  });

  it("in the metrics, alerts, settings, Compose file, scripts and error codes", () => {
    expect(unexpected(compareSurfaces(release, now))).toEqual([]);
  });

  it("in the tools of the MCP servers and the libredi program", async () => {
    const given = comparePrograms(programs as Programs, await programsOf(ROOT, release.folder));
    expect(unexpected(given)).toEqual([]);
  }, 60_000);

  it("in the examples of its contracts", () => {
    expect(unexpected(exampleBreaks(release))).toEqual([]);
  });

  it("in its mappings, which give what they gave", async () => {
    expect(unexpected(await mappingBreaks(release))).toEqual([]);
  }, 120_000);

  it("in its flows, which convert their files as they did, byte for byte", async () => {
    expect(flowsOf(release).length).toBeGreaterThanOrEqual(6);
    expect(unexpected(await flowBreaks(release, registries.folder, work))).toEqual([]);
  }, 120_000);

  it("in its flows, which the api still takes and promotes", async () => {
    expect(unexpected(await installationBreaks(release))).toEqual([]);
  }, 120_000);

  it("in its EDIFACT samples, as valid as they were", async () => {
    expect(unexpected(await sampleBreaks(release, registries.folder))).toEqual([]);
  }, 60_000);

  it.each(CONNECTORS_FILES)("in %s, which the connectors' own test loads", async (path) => {
    // The copies the Go test reads are those of the release.
    expect(await readFile(connectorsCopy(path), "utf8")).toBe(release.text(path));
  });

  // Last: the tests above say what breaks.
  it("and nothing else is accepted", () => {
    expect(problemsOf(acceptedBreaks, baseline, now)).toEqual([]);
    if (found.length < 8) throw new Error("only when the 8 tests above ran: see those that failed");
    const stale = noLongerBreaks(acceptedBreaks, found.flat());
    expect(stale, "to take out of accepted-breaks.yaml").toEqual([]);
  });
});

/*
 * The same contracts against main as it was before the change: what no release has yet is used all the
 * same, by the console, by the other services and by whoever runs main.
 */
const before = commitBefore();
describe.skipIf(before === undefined)("this change breaks nothing of main", () => {
  let main: ReturnType<typeof snapshot>;
  beforeAll(() => {
    main = snapshot("main before this change", before as string);
  });
  afterAll(() => main?.remove());

  it("in the api, the schemas of the files, the jobs and the alerts", () => {
    expect(notAccepted(compareContracts(main, now))).toEqual([]);
  });

  it("in the metrics, alerts, settings, Compose file, scripts and error codes", () => {
    expect(notAccepted(compareSurfaces(main, now))).toEqual([]);
  });
});
