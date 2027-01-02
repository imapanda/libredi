import {
  type Content,
  checkAddress,
  checkClaim,
  chunksOf,
  concat,
  corrupted,
  type ListableArchive,
  type ListedObject,
  type ListOptions,
  mismatch,
  notFound,
  type PutOptions,
  type PutResult,
  type RemovableArchive,
  type Sha256,
  sha256Of,
} from "./archive.ts";

/**
 * An archive in memory, for the tests of the services that use one. It follows the same contract
 * as the filesystem backend and passes the same conformance suite.
 */
export class MemoryArchive implements RemovableArchive, ListableArchive {
  readonly #objects = new Map<Sha256, Uint8Array>();
  readonly #storedAt = new Map<Sha256, Date>();
  readonly #claims = new Set<string>();

  async put(content: Content, options: PutOptions = {}): Promise<PutResult> {
    if (options.expectedSha256 !== undefined) checkAddress(options.expectedSha256);
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of chunksOf(content)) {
      chunks.push(chunk.slice());
      size += chunk.length;
    }
    const bytes = concat(chunks, size);
    const sha256 = sha256Of(bytes);
    if (options.expectedSha256 !== undefined && options.expectedSha256 !== sha256) {
      throw mismatch(options.expectedSha256, sha256);
    }
    const existing = this.#objects.get(sha256);
    this.#storedAt.set(sha256, new Date());
    if (existing && sha256Of(existing) === sha256) return { sha256, size, created: false };
    this.#objects.set(sha256, bytes);
    return { sha256, size, created: existing === undefined };
  }

  async get(sha256: Sha256): Promise<Uint8Array> {
    const bytes = this.#objects.get(checkAddress(sha256));
    if (!bytes) throw notFound(sha256);
    const actual = sha256Of(bytes);
    if (actual !== sha256) throw corrupted(sha256, actual);
    return bytes.slice();
  }

  async *read(sha256: Sha256): AsyncIterable<Uint8Array> {
    yield await this.get(sha256);
  }

  async stat(sha256: Sha256): Promise<{ size: number } | undefined> {
    const bytes = this.#objects.get(checkAddress(sha256));
    return bytes ? { size: bytes.length } : undefined;
  }

  async has(sha256: Sha256): Promise<boolean> {
    return (await this.stat(sha256)) !== undefined;
  }

  async *list(options: ListOptions = {}): AsyncIterable<ListedObject> {
    const after = options.after === undefined ? "" : checkAddress(options.after);
    for (const sha256 of [...this.#objects.keys()].sort()) {
      const bytes = this.#objects.get(sha256);
      if (sha256 <= after || !bytes) continue;
      yield { sha256, size: bytes.length, storedAt: this.#storedAt.get(sha256) ?? new Date(0) };
    }
  }

  async claim(database: string): Promise<string[]> {
    this.#claims.add(checkClaim(database));
    return this.claims();
  }

  async claims(): Promise<string[]> {
    return [...this.#claims].sort();
  }

  async storedAt(sha256: Sha256): Promise<Date | undefined> {
    return this.#objects.has(checkAddress(sha256)) ? this.#storedAt.get(sha256) : undefined;
  }

  async remove(sha256: Sha256): Promise<boolean> {
    return this.#objects.delete(checkAddress(sha256));
  }

  /** Changes the stored bytes of an object, to test that a reader notices. Tests only. */
  damage(sha256: Sha256, bytes: Uint8Array): void {
    if (!this.#objects.has(checkAddress(sha256))) throw notFound(sha256);
    this.#objects.set(sha256, bytes.slice());
  }
}
