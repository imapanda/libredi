/** A position in the input: line and column both start at 1, and columns count bytes. */
export interface LineColumn {
  readonly line: number;
  readonly column: number;
}

const BLOCK = 1 << 16;

/**
 * Maps byte offsets to lines and columns. It remembers the line at the start of every 64 KiB block
 * (two numbers per block) and scans at most one block per lookup, so its memory does not depend on
 * the number of lines. The index is made by the first lookup, in one pass: a file with nothing to
 * report never pays for it. A lookup goes on from the last one when that is nearer, so that those of a
 * list of issues, which come nearly in order, do not each scan a block.
 *
 * A line ends at LF, at CR LF, or at a CR that is not followed by LF.
 */
export class LineIndex {
  readonly #bytes: Uint8Array;
  /** Lines ended before the first byte of each block. */
  #linesBefore: Uint32Array | null = null;
  /** Offset of the start of the line that holds the first byte of each block. */
  #lineStartAt: Uint32Array | null = null;
  /** The last lookup. */
  #last = { offset: 0, lines: 0, lineStart: 0 };

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
  }

  /** `offset` may be the length of the input, the position just after its last byte. */
  locate(offset: number): LineColumn {
    if (!Number.isInteger(offset) || offset < 0 || offset > this.#bytes.length) {
      throw new RangeError(
        `offset must be an integer from 0 to ${this.#bytes.length}, not ${offset}`,
      );
    }
    if (this.#linesBefore === null || this.#lineStartAt === null) {
      this.#build();
    }
    const block = Math.floor(offset / BLOCK);
    const last = this.#last;
    const at =
      last.offset <= offset && last.offset >= block * BLOCK
        ? this.#scan(last.offset, offset, last.lines, last.lineStart)
        : this.#scan(
            block * BLOCK,
            offset,
            (this.#linesBefore as Uint32Array)[block] as number,
            (this.#lineStartAt as Uint32Array)[block] as number,
          );
    this.#last = { offset, ...at };
    return { line: at.lines + 1, column: offset - at.lineStart + 1 };
  }

  #build(): void {
    const length = this.#bytes.length;
    const blocks = Math.floor(length / BLOCK) + 1;
    const linesBefore = new Uint32Array(blocks);
    const lineStartAt = new Uint32Array(blocks);
    let at = { lines: 0, lineStart: 0 };
    for (let block = 0; block < blocks; block++) {
      linesBefore[block] = at.lines;
      lineStartAt[block] = at.lineStart;
      at = this.#scan(block * BLOCK, Math.min(length, (block + 1) * BLOCK), at.lines, at.lineStart);
    }
    this.#linesBefore = linesBefore;
    this.#lineStartAt = lineStartAt;
  }

  #scan(
    from: number,
    to: number,
    lines: number,
    lineStart: number,
  ): { lines: number; lineStart: number } {
    const bytes = this.#bytes;
    let count = lines;
    let start = lineStart;
    for (let i = from; i < to; i++) {
      const byte = bytes[i];
      if (byte === 0x0a || (byte === 0x0d && bytes[i + 1] !== 0x0a)) {
        count++;
        start = i + 1;
      }
    }
    return { lines: count, lineStart: start };
  }
}
