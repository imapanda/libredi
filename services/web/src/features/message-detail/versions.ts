import type { Components } from "@libredi/contracts/api";

type MappingVersionRef = Components["schemas"]["MappingVersionRef"];

/** A mapping version as a person reads it: `orders in v2`. */
export const versionLabel = (ref: MappingVersionRef) => `${ref.name} v${ref.version}`;

/**
 * The versions a move or an output ran with, by name: those the api resolved (#478 records their
 * ids), else the names the worker wrote before (`orders-in@2`).
 */
export function versionLabels(
  mappings: readonly MappingVersionRef[],
  fallback: readonly string[] = [],
): string[] {
  return mappings.length > 0 ? mappings.map(versionLabel) : [...fallback];
}
