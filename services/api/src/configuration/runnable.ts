import { flowOfRecord } from "@libredi/worker/flows";
import { contrlEndpointOf, type Flow } from "./model.ts";

/**
 * Why the worker could not run a flow that is promoted, or undefined when it can (#736): every
 * message of it would fail in production with this reason. It is the worker's own reading of a flow,
 * not a copy of its rules, of what the gate does not say by itself: the versions of the mappings
 * exist and are frozen by the promotion. Which directories the worker has, only the worker knows:
 * a flow of one that was never built there is not found out here (#748).
 */
export function cannotRun(
  flow: Flow,
  environment: string,
  /** The name of its destination endpoint, null when it names none. */
  destinationEndpoint: string | null,
  /** Those of its mappings, for an e-invoice: the worker reads what each gives (#727). None otherwise. */
  documents: readonly Readonly<Record<string, unknown>>[] = [],
): string | undefined {
  const { syntax, direction, messageType, messageVersion, associationCode, settings } = flow;
  // Said by the gate, in its own words, with the document at fault.
  const { overrides: _overrides, ...rest } = settings;
  try {
    flowOfRecord(
      {
        id: flow.id,
        environment,
        isProduction: true,
        direction,
        syntax,
        messageType,
        messageVersion,
        associationCode,
        acknowledgement: contrlEndpointOf(flow) === undefined ? "none" : flow.acknowledgement,
        settings: rest,
        enabled: true,
        destinationEndpoint,
        mappings: (documents.length === 0 ? [{}] : documents).map((document, index) => ({
          versionId: String(index),
          mappingId: String(index),
          name: "",
          version: 1,
          status: "promoted",
          document,
        })),
        destinationShared: false,
        acknowledgementsShared: false,
      },
      [],
    );
    return undefined;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return reason.replace(/^Flow \S+: /, "");
  }
}
