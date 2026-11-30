import { createHash } from "node:crypto";

/*
 * The content-addressed archive (ADR 5): every raw and rendered file is stored once, under the
 * SHA-256 of its bytes, and never changed. A file is written once (a second write of the same bytes
 * finds it there and does nothing) and checked when it is read: bytes that no longer match their
 * address are an error, never returned.
 */

/** A file of the archive, stored or read. */
export interface Stored {
  /** The SHA-256 of the bytes, 64 lower-case hexadecimal digits: the address of the file. */
  readonly sha256: string;
  readonly size: number;
}

export interface Archive {
  /** Stores the bytes once; `created` is false when they were there already. */
  put(bytes: Uint8Array): Promise<Stored & { readonly created: boolean }>;
  /** The bytes at an address, checked against it. */
  get(sha256: string): Promise<Uint8Array>;
  /** Whether the archive has a file at this address (not checked). */
  has(sha256: string): Promise<boolean>;
}

export type ArchiveErrorCode =
  /** The address is not a SHA-256. */
  | "INVALID_ADDRESS"
  /** No file at this address. */
  | "NOT_FOUND"
  /** The bytes at this address do not have this SHA-256: the storage changed them. */
  | "CORRUPT"
  /** The storage failed: a disk, a network, a refusal of the server. */
  | "STORAGE_FAILED";

export class ArchiveError extends Error {
  override readonly name = "ArchiveError";
  readonly code: ArchiveErrorCode;
  readonly sha256: string | null;

  constructor(
    code: ArchiveErrorCode,
    message: string,
    sha256: string | null = null,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.code = code;
    this.sha256 = sha256;
  }
}

const ADDRESS = /^[0-9a-f]{64}$/;

export function sha256Of(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The address, checked: lower-case hexadecimal only, so that it can be part of a path or a key. */
export function checkAddress(sha256: string): string {
  if (!ADDRESS.test(sha256)) {
    throw new ArchiveError(
      "INVALID_ADDRESS",
      `${JSON.stringify(sha256).slice(0, 80)} is not a SHA-256 address`,
    );
  }
  return sha256;
}

/** The bytes, if they have the SHA-256 of their address; a CORRUPT error otherwise. */
export function verified(sha256: string, bytes: Uint8Array): Uint8Array {
  const actual = sha256Of(bytes);
  if (actual !== sha256) {
    throw new ArchiveError(
      "CORRUPT",
      `the file at ${sha256} has ${bytes.length} bytes whose SHA-256 is ${actual}: the storage changed it`,
      sha256,
    );
  }
  return bytes;
}
