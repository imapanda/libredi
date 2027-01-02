import type { Mapping } from "@libredi/mapping";
import { type MappingPool, mappingSource, timeFor } from "@libredi/mapping/pool";

/**
 * The output of a mapping for a real document, as the translator gives it in production: from a
 * file, which has the time that its size asks for, `timeoutMs` for each MiB and for one at least.
 */
export async function mapFile(
  pool: MappingPool,
  mapping: Mapping,
  document: unknown,
  timeoutMs?: number,
): Promise<Record<string, unknown>> {
  const file = new TextEncoder().encode(JSON.stringify(document));
  const output = await pool.runJson(mappingSource(mapping), file, {
    timeoutMs: timeFor(file.length, timeoutMs),
  });
  return JSON.parse(new TextDecoder().decode(output)) as Record<string, unknown>;
}
