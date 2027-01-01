import { ApiError, type LibrediApi } from "@libredi/api-client";
import {
  CANONICAL_INVALID,
  canonicalProblemText,
  canonicalSide,
  chainProblem,
  inputProblem,
  outputProblem,
  withCanonicalType,
} from "@libredi/contracts/canonical-check";
import { MappingError } from "@libredi/mapping";
import { createMappingPool, type MappingPool } from "@libredi/mapping/pool";
import type { MappingDocument } from "./mapping-file.ts";

/*
 * What fixtures cannot tell an operator before an upgrade (#638): whether the messages an instance
 * mapped lately would still be mapped. Each of their documents, read from the instance as the
 * worker recorded it, goes again through the mappings that lead to its canonical document, which
 * is checked as this release checks it in production. Nothing is written or sent.
 */

/** The most messages a page of the API holds. */
const PAGE = 100;

/** The states of a message that was mapped, and did not fail since. */
const MAPPED = ["mapped", "delivered", "acknowledged"] as const;

/** Problems listed; the others are counted. */
const MOST_LISTED = 50;

/** Documents read of one message: a file of a thousand orders says no more than its first ones. */
const MOST_DOCUMENTS = 100;

/** A promoted version of a mapping. */
export interface PromotedVersion {
  readonly mappingId: string;
  readonly version: number;
  readonly mapping: MappingDocument;
}

/**
 * The version that maps the next message like one that `version` of a mapping mapped: that version
 * while it is promoted, else the last promoted one. So that a mapping corrected after a first
 * recheck is checked on the documents that failed.
 */
function versionNow(
  promoted: readonly PromotedVersion[],
  ref: { readonly mappingId: string; readonly version: number },
): PromotedVersion | undefined {
  const versions = promoted.filter((candidate) => candidate.mappingId === ref.mappingId);
  return (
    versions.find((candidate) => candidate.version === ref.version) ??
    versions.toSorted((a, b) => b.version - a.version)[0]
  );
}

/** Why a document would fail on this release, in a line, or null when it would not. */
async function refusalOf(
  mappings: readonly MappingDocument[],
  read: unknown,
  pool: MappingPool,
): Promise<string | null> {
  const reader = mappings[0] as MappingDocument;
  let current = withCanonicalType(reader, read);
  let problem = inputProblem(reader, current);
  for (const mapping of mappings) {
    // What comes after the canonical document is not what the check is about.
    if (problem !== null || canonicalSide(mapping)?.side !== "output") break;
    try {
      current = await pool.run(mapping, current);
    } catch (error) {
      if (!(error instanceof MappingError)) throw error;
      const field = error.field === null ? "" : ` in ${error.field}`;
      return `${error.code}${field}: ${error.message}`;
    }
    problem = outputProblem(mapping, current);
  }
  if (problem === null) return null;
  const at = problem.path === "" ? "" : ` in ${problem.path}`;
  return `${CANONICAL_INVALID}${at}: ${canonicalProblemText(problem)}`;
}

/** What an instance answers for what its retention removed since the list was read. */
async function kept<T>(call: Promise<T>): Promise<T | undefined> {
  try {
    return await call;
  } catch (error) {
    if (error instanceof ApiError && (error.status === 404 || error.status === 410)) return;
    throw error;
  }
}

export interface RecheckedMessages {
  readonly lines: string[];
  /** Messages that this release would refuse. */
  readonly failing: number;
  /** Documents that went through their mappings again. */
  readonly documents: number;
}

/**
 * The newest `most` messages of each environment in each state of a mapped message, through the
 * versions of `promoted` that would map them now. What is not checked is counted and said.
 */
export async function recheckMessages(
  api: LibrediApi,
  promoted: readonly PromotedVersion[],
  options: { readonly most: number; readonly timeoutMs: number },
): Promise<RecheckedMessages> {
  const pool = createMappingPool({ size: 1, limits: { timeoutMs: options.timeoutMs } });
  const problems: string[] = [];
  const used = new Set<PromotedVersion>();
  const seen = new Set<string>();
  const count = { messages: 0, documents: 0, failing: 0, unmapped: 0, gone: 0, beyond: 0 };

  /**
   * One message, document by document: whether this release takes them all, or null when no mapping
   * ever ran on it, as on an acknowledgement (CONTRL).
   */
  async function accepts(
    environment: string,
    message: { readonly id: string; readonly direction: "inbound" | "outbound" },
  ): Promise<boolean | null> {
    const { id, direction } = message;
    const history = await kept(api.getMessageHistory({ params: { id } }));
    if (history === undefined) {
      count.gone++;
      return true;
    }
    if (history.processedWith === null) return null;
    const versions = history.processedWith.mappings.map((ref) => versionNow(promoted, ref));
    if (versions.length === 0 || versions.includes(undefined)) {
      count.unmapped++;
      return true;
    }
    for (const version of versions as PromotedVersion[]) used.add(version);
    count.messages++;
    const mappings = (versions as PromotedVersion[]).map((version) => version.mapping);
    const where = `FAIL message ${id} (${environment})`;
    const chain = chainProblem(direction, mappings);
    if (chain !== null) {
      problems.push(`${where}: FLOW_NOT_CONFIGURED: ${chain}`);
      return false;
    }
    let accepted = true;
    count.beyond += Math.max(0, history.documents.length - MOST_DOCUMENTS);
    for (const document of history.documents.slice(0, MOST_DOCUMENTS)) {
      // What the first mapping reads: the partner's message as a tree, or the ERP's document.
      const form = direction === "inbound" ? document.edifact : document.canonical;
      const bytes =
        form === null
          ? undefined
          : await kept(api.getMessageFile({ params: { id, sha256: form.sha256 } }));
      if (bytes === undefined) {
        count.gone++;
        continue;
      }
      count.documents++;
      let why: string | null;
      try {
        why = await refusalOf(mappings, JSON.parse(new TextDecoder().decode(bytes)), pool);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        why = "the document the instance keeps is not JSON";
      }
      if (why === null) continue;
      accepted = false;
      problems.push(`${where}, document ${document.position}: ${why}`);
    }
    return accepted;
  }

  try {
    for (const { name } of (await api.listEnvironments()).items) {
      for (const state of MAPPED) {
        // A whole page, for the acknowledgements among them, which take no place of the others.
        const query = { environment: name, state, limit: String(PAGE) };
        let taken = 0;
        for (const message of (await api.listMessages({ query })).items) {
          if (taken === options.most) break;
          // A message delivered between two lists is in both.
          if (seen.has(message.id)) continue;
          seen.add(message.id);
          const accepted = await accepts(name, message);
          if (accepted !== null) taken++;
          if (accepted === false) count.failing++;
        }
      }
    }
  } finally {
    await pool.close();
  }

  const lines = [
    `Messages: ${count.documents} documents of ${count.messages} messages mapped lately went through the promoted versions again.`,
    ...problems.slice(0, MOST_LISTED),
  ];
  const more = problems.length - MOST_LISTED;
  if (more > 0) lines.push(`... and ${more} more documents`);
  const leftOut = [
    [count.unmapped, "messages whose mappings have no promoted version"],
    [count.gone, "documents or messages that the instance no longer keeps"],
    [count.beyond, `documents beyond the first ${MOST_DOCUMENTS} of their message`],
  ] as const;
  for (const [number, what] of leftOut) if (number > 0) lines.push(`Left out: ${number} ${what}.`);
  for (const version of promoted.filter((candidate) => !used.has(candidate))) {
    lines.push(
      `Not seen in these messages: mapping ${version.mappingId} version ${version.version} (${version.mapping.name}), checked on its fixtures only.`,
    );
  }
  return { lines, failing: count.failing, documents: count.documents };
}
