import { ApiError, type LibrediApi } from "@libredi/api-client";
import {
  CANONICAL_INVALID,
  canonicalSide,
  inputProblem,
  outputProblem,
  problemText,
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

/** The states of a message that was mapped, and did not fail since. */
const MAPPED = ["mapped", "delivered", "acknowledged"] as const;

/** Problems listed; the others are counted. */
const MOST_LISTED = 50;

/** The syntaxes a partner's message is written in: its tree is the `edifact` form of a document. */
const MESSAGE_SYNTAXES = new Set(["edifact", "x12"]);

/** The name of a mapping version among the promoted ones. */
export const versionKey = (mappingId: string, version: number): string => `${mappingId}/${version}`;

/** Why a document would fail on this release, in a line, or null when it would not. */
async function refusalOf(
  mappings: readonly MappingDocument[],
  read: unknown,
  pool: MappingPool,
): Promise<string | null> {
  const [reader] = mappings;
  if (reader === undefined) return null;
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
  return `${CANONICAL_INVALID}${at}: ${problemText(problem)}`;
}

export interface RecheckedMessages {
  readonly lines: string[];
  /** Messages with a document that this release would refuse. */
  readonly failing: number;
}

/**
 * The newest `most` messages of each environment in each state of a mapped message, through the
 * promoted versions that mapped them (`promoted`, by {@link versionKey}): one that a version since
 * replaced mapped, or a draft, says nothing of what runs after the upgrade, and is left out.
 */
export async function recheckMessages(
  api: LibrediApi,
  promoted: ReadonlyMap<string, MappingDocument>,
  options: { readonly most: number; readonly timeoutMs: number },
): Promise<RecheckedMessages> {
  const pool = createMappingPool({ size: 1, limits: { timeoutMs: options.timeoutMs } });
  const problems: string[] = [];
  const used = new Set<string>();
  let messages = 0;
  let documents = 0;
  let failing = 0;
  let replaced = 0;
  let gone = 0;

  /** The problems of one message, document by document. */
  async function checkMessage(environment: string, id: string): Promise<void> {
    const history = await api.getMessageHistory({ params: { id } });
    const versions = (history.processedWith?.mappings ?? []).map((ref) =>
      versionKey(ref.mappingId, ref.version),
    );
    const mappings = versions.map((key) => promoted.get(key));
    if (mappings.length === 0 || mappings.includes(undefined)) {
      replaced++;
      return;
    }
    const [reader] = mappings as MappingDocument[];
    const fromMessage =
      reader?.flow.direction === "inbound" && MESSAGE_SYNTAXES.has(reader.flow.message.syntax);
    for (const key of versions) used.add(key);
    messages++;
    let refused = false;
    for (const document of history.documents) {
      const form = fromMessage ? document.edifact : document.canonical;
      if (form === null) continue;
      let bytes: Uint8Array;
      try {
        bytes = await api.getMessageFile({ params: { id, sha256: form.sha256 } });
      } catch (error) {
        // Retention removes the files of a message before its record.
        if (!(error instanceof ApiError) || (error.status !== 404 && error.status !== 410)) {
          throw error;
        }
        gone++;
        continue;
      }
      documents++;
      const why = await refusalOf(
        mappings as MappingDocument[],
        JSON.parse(new TextDecoder().decode(bytes)),
        pool,
      );
      if (why === null) continue;
      refused = true;
      problems.push(`FAIL message ${id} (${environment}), document ${document.position}: ${why}`);
    }
    if (refused) failing++;
  }

  try {
    for (const { name } of (await api.listEnvironments()).items) {
      for (const state of MAPPED) {
        const query = { environment: name, state, limit: String(options.most) };
        for (const { id } of (await api.listMessages({ query })).items) {
          await checkMessage(name, id);
        }
      }
    }
  } finally {
    await pool.close();
  }

  const unused = [...promoted].filter(([key]) => !used.has(key));
  const lines = [
    `Messages: ${documents} documents of ${messages} messages mapped lately by promoted versions went through them again.`,
    ...problems.slice(0, MOST_LISTED),
  ];
  const more = problems.length - MOST_LISTED;
  if (more > 0) lines.push(`... and ${more} more documents`);
  if (replaced > 0) lines.push(`Left out: ${replaced} messages that no promoted version mapped.`);
  if (gone > 0) lines.push(`Left out: ${gone} documents the instance no longer keeps.`);
  for (const [key, mapping] of unused) {
    lines.push(
      `Not seen in these messages: mapping ${key.replace("/", " version ")} (${mapping.name}), checked on its fixtures only.`,
    );
  }
  return { lines, failing };
}
