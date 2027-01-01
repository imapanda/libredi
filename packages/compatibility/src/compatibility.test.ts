import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { corpusRegistryFolder } from "@libredi/cli/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  acceptedBreaks,
  type Break,
  expectNoBreak,
  noLongerBreaks,
  problemsOf,
} from "./accepted.ts";
import { baseline, commitBefore, ROOT, snapshot, type Tree, workingTree } from "./baseline.ts";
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

/** Keeps what breaks for the last test, and fails on what nobody accepted, saying what to do. */
function expectKept(breaks: readonly (Break | string)[]): void {
  found.push(breaks);
  expectNoBreak(breaks, baseline.release);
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
    expectKept(compareContracts(release, now));
  });

  it("in the metrics, alerts, settings, Compose file, scripts and error codes", () => {
    expectKept(compareSurfaces(release, now));
  });

  it("in the tools of the MCP servers and the libredi program", async () => {
    const given = comparePrograms(programs as Programs, await programsOf(ROOT, release.folder));
    expectKept(given);
  }, 60_000);

  it("in the examples of its contracts", () => {
    expectKept(exampleBreaks(release));
  });

  it("in its mappings, which give what they gave", async () => {
    expectKept(await mappingBreaks(release));
  }, 120_000);

  it("in its flows, which convert their files as they did, byte for byte", async () => {
    expect(flowsOf(release).length).toBeGreaterThanOrEqual(6);
    expectKept(await flowBreaks(release, registries.folder, work));
  }, 120_000);

  it("in its flows, which the api still takes and promotes", async () => {
    expectKept(await installationBreaks(release));
  }, 120_000);

  it("in its EDIFACT samples, as valid as they were", async () => {
    expectKept(await sampleBreaks(release, registries.folder));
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

  const expectKeptFromMain = (compare: (before: Tree, after: Tree) => string[]) => {
    const released = snapshot(baseline.release, baseline.commit);
    try {
      // What the release had too is said by the tests above, with what it needs.
      const known = new Set(compare(released, now));
      const breaks = compare(main, now).filter((one) => !known.has(one));
      expectNoBreak(breaks, "main", true);
    } finally {
      released.remove();
    }
  };

  it("in the api, the schemas of the files, the jobs and the alerts", () => {
    expectKeptFromMain(compareContracts);
  });

  it("in the metrics, alerts, settings, Compose file, scripts and error codes", () => {
    expectKeptFromMain(compareSurfaces);
  });
});
