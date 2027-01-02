import { afterEach, describe, expect, it, vi } from "vitest";
import { packedDocuments } from "./packed-documents.ts";

afterEach(() => vi.restoreAllMocks());

const documents = Array.from({ length: 30 }, (_, i) => ({ number: `é${i}`, lines: [{ q: i }] }));
const read = async (sha256: string) =>
  new TextEncoder().encode(JSON.stringify(documents[Number(sha256)]));

describe("the documents of a message, held packed", () => {
  it("are an array like any other for what writes them", async () => {
    const packed = await packedDocuments(read, Object.keys(documents));
    expect(Array.isArray(packed)).toBe(true);
    expect(packed).toHaveLength(30);
    expect(packed[3]).toEqual(documents[3]);
    expect([...packed.entries()]).toEqual([...documents.entries()]);
    expect(JSON.stringify(packed, null, 2)).toBe(JSON.stringify(documents, null, 2));
    expect(await packedDocuments(read, [])).toEqual([]);
  });

  it("are parsed when they are read, and only the last one is kept as an object", async () => {
    const packed = await packedDocuments(read, Object.keys(documents));
    const parse = vi.spyOn(JSON, "parse");
    // Twice each, as a format that checks a document before it writes it does.
    for (const index of packed.keys()) expect(packed[index]).toBe(packed[index]);
    expect(parse).toHaveBeenCalledTimes(30);
    expect(packed[0]).not.toBe(undefined);
    expect(parse).toHaveBeenCalledTimes(31);
  });

  it("take their own size, not that of the buffers they were packed in", async () => {
    const copy = vi.spyOn(Uint8Array, "from");
    await packedDocuments(read, Object.keys(documents));
    const held = copy.mock.results.map(({ value }) => (value as Uint8Array).buffer.byteLength);
    expect(held).toHaveLength(30);
    expect(Math.max(...held)).toBeLessThan(200);
  });
});
