import jsonataPackage from "jsonata/package.json" with { type: "json" };

/**
 * The engine mappings run on, such as `jsonata 2.3.1`. A promoted mapping version is frozen, the
 * engine is not: the worker records it with each mapped message, and `libredi recheck` names it
 * when it runs the fixtures of the promoted versions again before an upgrade (#409).
 */
export const MAPPING_ENGINE = `jsonata ${jsonataPackage.version}`;
