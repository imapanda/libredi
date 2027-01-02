import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseInterchanges, readMessage } from "@libredi/edifact";
import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
import { compileMapping } from "@libredi/mapping";
import { describe, expect, it } from "vitest";
import { loadFlow } from "./flow.ts";

/*
 * What a partner's message says and the first mapping of a flow, which reads it, drops without a
 * word (#178). The mapping of a transport instruction walks the whole message and refuses what it
 * does not read, since a carrier does what it is told and no more. Here each element and component
 * of each segment is changed or added, one at a time, and a segment nobody knows is put in each
 * group: the canonical document changes, or the mapping refuses, or its table `leftOut` lists the
 * place. reference-losses.test.ts does the same for the second mapping, from the canonical document.
 */

type Json = Record<string, unknown>;
type Path = readonly (string | number)[];

/** How many components each element of a segment has in D.96A: 0 for a simple element. */
const SHAPE: Readonly<Record<string, readonly number[]>> = {
  BGM: [4, 0, 0, 0],
  DTM: [3],
  TSR: [3, 6, 3, 3],
  FTX: [0, 0, 3, 5, 0],
  CNT: [3],
  RFF: [4],
  CPI: [3, 3, 0],
  TDT: [0, 0, 2, 2, 4, 0, 3, 5, 0],
  NAD: [0, 3, 5, 6, 4, 0, 0, 0, 0],
  CTA: [0, 2],
  COM: [2],
  GID: [0, 5, 5, 5],
  MEA: [0, 4, 5, 0],
  PCI: [0, 10, 0, 3],
  GIN: [0, 2, 2, 2, 2, 2],
};

const folder = fileURLToPath(new URL("../../../examples/flows/iftmin-to-csv/", import.meta.url));

/** The message of the flow's fixture, with a date after one of its references. */
async function sample() {
  const bytes = readFileSync(`${folder}fixtures/tra-0001.edi`);
  const message = parseInterchanges(bytes).interchanges[0]?.items[0];
  if (message?.kind !== "message") throw new Error("the fixture has no message");
  const document = structuredClone(readMessage(message, corpusRegistries)) as Json;
  const [first] = document["SG3"] as Json[];
  if (first !== undefined) first["DTM"] = [{ e1: { c1: "171", c2: "20301015", c3: "102" } }];
  return document;
}

/** Where a part is, without which one of several: `SG18.GID.e2.c1`. */
const place = (path: Path) => path.filter((key) => typeof key === "string").join(".");

/** The places of the segments of the message and of its groups, the message itself included. */
function* nodes(value: unknown, path: Path): Generator<{ path: Path; segment?: string }> {
  if (Array.isArray(value)) {
    for (const [i, item] of value.entries()) yield* nodes(item, [...path, i]);
    return;
  }
  const last = path.filter((key) => typeof key === "string").at(-1) as string | undefined;
  if (last !== undefined && SHAPE[last] !== undefined) {
    yield { path, segment: last };
    return;
  }
  if (last === "interchange" || last === "message") return;
  yield { path };
  for (const [key, inner] of Object.entries(value as Json)) yield* nodes(inner, [...path, key]);
}

const at = (document: Json, path: Path): Json =>
  path.reduce<unknown>((node, key) => (node as Json)[key], document) as Json;

describe("a transport instruction", async () => {
  const mapping = (await loadFlow(`${folder}flow.yaml`)).mappings[0];
  if (mapping === undefined) throw new Error("the flow has no first mapping");
  const compiled = compileMapping(mapping);
  const message = await sample();
  const leftOut = Object.keys(mapping.lookups?.["leftOut"] ?? {});
  const mapped = (input: Json) =>
    compiled.run(input).then(
      (output) => JSON.stringify(output),
      (error: unknown) => `refused: ${(error as Error).message}`,
    );
  const change = (path: Path, edit: (node: Json) => void) => {
    const input = structuredClone(message);
    edit(at(input, path));
    return mapped(input);
  };
  const before = await mapped(message);

  it("is read whole, or refused, or its table `leftOut` lists what is not", async () => {
    expect(before).not.toMatch(/^refused/);
    const silent = new Set<string>();
    let tried = 0;
    for (const { path, segment } of nodes(message, [])) {
      for (const [e, components] of (SHAPE[segment ?? ""] ?? []).entries()) {
        const element = `e${e + 1}`;
        const parts = Array.from({ length: components }, (_, c) => `c${c + 1}`);
        for (const part of parts.length === 0 ? [undefined] : parts) {
          const after = await change(path, (node) => {
            if (part !== undefined) node[element] ??= {};
            // An element that may repeat is a list, and the first of them is changed.
            const inner = [node[element]].flat()[0] as Json;
            const [holder, key] = part === undefined ? [node, element] : [inner, part];
            holder[key] = holder[key] === undefined ? "ZZ" : `${holder[key] as string}9`;
          });
          tried += 1;
          if (after === before) silent.add(place([...path, element, ...(part ? [part] : [])]));
        }
      }
    }
    expect(tried).toBeGreaterThan(300);
    expect([...silent].filter((one) => !leftOut.includes(one)).sort()).toEqual([]);
    // What the table lists is there to be left out, and is.
    const envelope = ["interchange", "message"];
    expect(leftOut.filter((one) => !silent.has(one) && !envelope.includes(one))).toEqual([]);
  });

  it("is refused with a segment that the mapping does not know, wherever it stands", async () => {
    for (const { path, segment } of nodes(message, [])) {
      if (segment !== undefined) continue;
      const after = await change(path, (node) => {
        node["ZZZ"] = [{ e1: "X" }];
      });
      expect(after).toMatch(/^refused: .*does not read/);
      expect(after).toContain(place([...path, "ZZZ"]));
    }
  });
});
