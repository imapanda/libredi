/*
 * Duplicate detection at intake (ADR 5, reliability rule 3): a message is a duplicate when its
 * content, or one of its interchanges, was already received as an original. A duplicate is
 * recorded and flagged, never processed.
 *
 * The rules are keys; a store keeps which message owns each key. A message claims all its keys at
 * once: either it gets them all and is an original, or one is owned already and it is a duplicate
 * of that owner, and it claims none. The claim must be atomic in the store, so that two copies of a
 * file received at the same moment cannot both be originals: in PostgreSQL, the partial unique
 * indexes of the data model (api.messages, api.interchanges) and one transaction do it; the memory
 * store here does it for tests and for services that run without a database yet.
 */

export type Environment = "test" | "production";
export type Direction = "inbound" | "outbound";

/** A party of UNB (S002, S003): its identifier and qualifier, as written. */
export interface Party {
  readonly id: string;
  readonly qualifier?: string;
}

/** What identifies an interchange: who sent it to whom, and its control reference (UNB 0020). */
export interface InterchangeIdentity {
  readonly sender: Party;
  readonly recipient: Party;
  readonly controlReference: string;
}

/** What intake knows of a message when it checks it. */
export interface Intake {
  readonly messageId: string;
  readonly environment: Environment;
  readonly direction: Direction;
  /** The partner, once known (from the endpoint, or from UNB); null before. */
  readonly partnerId: string | null;
  /** SHA-256 of the bytes, as 64 hexadecimal digits. */
  readonly contentSha256: string;
  /** The interchanges of the file, once read; empty for a file that has none (an ERP file). */
  readonly interchanges: readonly InterchangeIdentity[];
}

export type KeyKind = "content" | "interchange";

/** One rule applied to one message: a stable text, equal for two messages that repeat each other. */
export interface DuplicateKey {
  readonly kind: KeyKind;
  readonly value: string;
}

const SHA256 = /^[0-9a-f]{64}$/;

/**
 * The keys of a message. Content: environment, direction, partner and SHA-256 (two partners may
 * send the same bytes; a message without a partner yet counts as one more partner). Interchange:
 * environment, direction, sender and recipient with their qualifiers, and control reference. Values
 * are compared exactly, as written: `PO-1` and `po-1` are two references. Keys are JSON arrays,
 * so that no value can be read as a separator.
 */
export function duplicateKeys(intake: Intake): DuplicateKey[] {
  const sha = intake.contentSha256.toLowerCase();
  if (!SHA256.test(sha))
    throw new Error(`${JSON.stringify(intake.contentSha256)} is not a SHA-256`);
  const keys: DuplicateKey[] = [
    {
      kind: "content",
      value: JSON.stringify([intake.environment, intake.direction, intake.partnerId, sha]),
    },
  ];
  const seen = new Set<string>();
  for (const interchange of intake.interchanges) {
    if (
      interchange.controlReference === "" ||
      interchange.sender.id === "" ||
      interchange.recipient.id === ""
    ) {
      throw new Error("an interchange needs a sender, a recipient and a control reference");
    }
    const value = JSON.stringify([
      intake.environment,
      intake.direction,
      interchange.sender.id,
      interchange.sender.qualifier ?? "",
      interchange.recipient.id,
      interchange.recipient.qualifier ?? "",
      interchange.controlReference,
    ]);
    // The same interchange twice in one file is one key.
    if (!seen.has(value)) {
      seen.add(value);
      keys.push({ kind: "interchange", value });
    }
  }
  return keys;
}

/** Keeps which message owns each key. `claim` must be atomic: see the top of this file. */
export interface DuplicateStore {
  /**
   * Claims every key for the message, or none: returns the keys already owned, with their owner,
   * in the order given, and claims nothing when there is one. A key the message itself owns
   * already counts as claimed (a retried intake is not its own duplicate).
   */
  claim(
    messageId: string,
    keys: readonly DuplicateKey[],
  ): Promise<readonly { key: DuplicateKey; owner: string }[]>;
}

/** What intake decides: process an original, record and flag a duplicate. */
export type Verdict =
  | { readonly duplicate: false; readonly state: "received" }
  | {
      readonly duplicate: true;
      readonly state: "duplicate";
      /** The original: the owner of the first key that was taken, content first. */
      readonly duplicateOf: string;
      /** Why: which rule, and the original by that rule. */
      readonly matches: readonly { readonly kind: KeyKind; readonly original: string }[];
    };

/**
 * Checks a message at intake and claims its keys. An original is `received` and goes on; a
 * duplicate is recorded as `duplicate` of its original and is not processed.
 */
export async function checkIntake(store: DuplicateStore, intake: Intake): Promise<Verdict> {
  const taken = await store.claim(intake.messageId, duplicateKeys(intake));
  const first = taken[0];
  if (first === undefined) return { duplicate: false, state: "received" };
  return {
    duplicate: true,
    state: "duplicate",
    duplicateOf: first.owner,
    matches: taken.map(({ key, owner }) => ({ kind: key.kind, original: owner })),
  };
}

/** A store in memory, atomic because a claim runs without awaiting. For tests and for services that run without a database yet. */
export class MemoryDuplicateStore implements DuplicateStore {
  readonly #owners = new Map<string, string>();

  async claim(messageId: string, keys: readonly DuplicateKey[]) {
    const id = (key: DuplicateKey) => `${key.kind}:${key.value}`;
    const taken = keys
      .map((key) => ({ key, owner: this.#owners.get(id(key)) }))
      .filter(
        (entry): entry is { key: DuplicateKey; owner: string } =>
          entry.owner !== undefined && entry.owner !== messageId,
      );
    if (taken.length === 0) {
      for (const key of keys) this.#owners.set(id(key), messageId);
    }
    return taken;
  }

  /** The owner of a key, for tests. */
  owner(key: DuplicateKey): string | undefined {
    return this.#owners.get(`${key.kind}:${key.value}`);
  }
}
