import { promisify } from "node:util";
import { deflateRaw, inflateRawSync } from "node:zlib";
import { inParallel } from "./in-parallel.ts";

const pack = promisify(deflateRaw);
const decoder = new TextDecoder();

/** Documents read from the archive at the same time. */
const READS_AT_ONCE = 8;

/**
 * The JSON documents of a message as an array that holds them compressed: an element is parsed when
 * it is read, and only the last one read is kept as an object. What writes the files of a message
 * goes through its documents in order, several times for a format of several files, and needs them
 * one at a time, without changing them; as objects, the documents of a 40 MB file take ten times its size. JSON with the
 * same property names again and again compresses to a tenth of it or less, even at the fastest level.
 */
export async function packedDocuments(
  read: (sha256: string) => Promise<Uint8Array>,
  sha256s: readonly string[],
): Promise<readonly unknown[]> {
  // A copy of the exact size: zlib gives a part of a buffer of 16 KiB, which would be held whole.
  const packed = await inParallel(sha256s, READS_AT_ONCE, async (sha256) =>
    Uint8Array.from(await pack(await read(sha256), { level: 1 })),
  );
  let last: { readonly index: number; readonly document: unknown } | undefined;
  const documents: unknown[] = [];
  for (const [index, bytes] of packed.entries()) {
    Object.defineProperty(documents, index, {
      enumerable: true,
      get: () => {
        if (last?.index !== index) {
          // Let go of the last one before the next is made.
          last = undefined;
          last = { index, document: JSON.parse(decoder.decode(inflateRawSync(bytes))) };
        }
        return last.document;
      },
    });
  }
  return documents;
}
