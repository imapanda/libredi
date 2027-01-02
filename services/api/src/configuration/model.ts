/** The configuration of an instance, as the data model of PR #237 (0002_configuration.sql). */

export interface Environment {
  readonly key: string;
  readonly name: string;
  readonly isProduction: boolean;
  /** In shadow mode, nothing it sends leaves (docs/pilot.md). */
  readonly shadow?: boolean;
}

/** compose.shadow.yaml says it here to the api, as it says it to the connectors, which enforce it. */
const SHADOW_VARIABLE = "LIBREDI_SHADOW_MODE";

/** The environments of an installation, all in shadow mode when it is on. */
export function environmentsOf(env: NodeJS.ProcessEnv): readonly Environment[] {
  const mode = env[SHADOW_VARIABLE] || "off";
  if (mode !== "on" && mode !== "off") {
    throw new Error(`${SHADOW_VARIABLE} is on or off, not ${JSON.stringify(mode)}`);
  }
  return DEFAULT_ENVIRONMENTS.map((environment) => ({ ...environment, shadow: mode === "on" }));
}

export const DEFAULT_ENVIRONMENTS: readonly Environment[] = [
  { key: "test", name: "Test", isProduction: false },
  { key: "production", name: "Production", isProduction: true },
];

export type IdentifierScheme = "gln" | "siret" | "duns" | "edifact" | "x12" | "other";

export interface PartnerIdentifier {
  readonly scheme: IdentifierScheme;
  readonly qualifier: string;
  readonly value: string;
}

/**
 * A partner belongs to one environment (founder decision, 4 December 2026): its identifiers decide
 * which partner a file comes from, so an admin of test must not be able to change the ones of
 * production. The same partner in test and production is two rows with the same name, unique in an
 * environment; promotion carries a partner from test to production (#288).
 */
export interface Partner {
  readonly id: string;
  readonly environment: string;
  readonly name: string;
  readonly active: boolean;
  readonly identifiers: readonly PartnerIdentifier[];
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** How the references (UNB 0020) of the interchanges to a partner are written, and the next one. */
export interface InterchangeNumbering {
  /** Before the number: capital letters and digits. */
  readonly prefix: string;
  /** The digits of the number, padded with zeros; 0 for a number as it is. */
  readonly width: number;
  readonly next: number;
  /**
   * `unset`: nobody set it and no interchange left, the first will be 1. `set`: an administrator set
   * it, and no number was given since. `used`: numbers were given, and only go forward.
   */
  readonly state: "unset" | "set" | "used";
}

/** The longest reference of an interchange: an..14 (ISO 9735). */
const REFERENCE_LENGTH = 14;

/** The reference of the next interchange; null when it does not fit, and none can leave. */
export function nextReference({
  prefix,
  width,
  next,
}: Pick<InterchangeNumbering, "prefix" | "width" | "next">): string | null {
  const digits = String(next);
  if (width > 0 && digits.length > width) return null;
  const reference = prefix + digits.padStart(width, "0");
  return reference.length > REFERENCE_LENGTH ? null : reference;
}

export type EndpointKind =
  | "sftp-folder"
  | "sftp-remote"
  | "ftp-remote"
  | "as2"
  | "http-webhook"
  | "mailbox"
  | "local-folder";

export interface Endpoint {
  readonly id: string;
  readonly environment: string;
  readonly partnerId: string | null;
  readonly name: string;
  readonly kind: EndpointKind;
  readonly settings: Readonly<Record<string, unknown>>;
  readonly enabled: boolean;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface Mapping {
  readonly id: string;
  readonly name: string;
  readonly createdAt: Date;
}

export type MappingStatus = "draft" | "promoted" | "retired";

/** A mapping and the number of its newest version, null before the first. */
export interface ListedMapping extends Mapping {
  readonly latestVersion: number | null;
}

/** What is known of a version without reading its document, which can take 5 MiB (#581). */
export interface MappingVersionInfo {
  readonly mappingId: string;
  readonly version: number;
  readonly status: MappingStatus;
  readonly sha256: string;
  readonly createdAt: Date;
  readonly promotedAt: Date | null;
}

export interface MappingVersion extends MappingVersionInfo {
  readonly document: Readonly<Record<string, unknown>>;
}

export interface FlowMapping {
  readonly mappingId: string;
  readonly version: number;
}

export interface Flow {
  readonly id: string;
  readonly environment: string;
  readonly partnerId: string;
  readonly name: string;
  readonly direction: "inbound" | "outbound";
  readonly syntax: "edifact" | "x12";
  readonly messageType: string;
  readonly messageVersion: string;
  readonly associationCode: string;
  readonly sourceEndpointId: string | null;
  readonly destinationEndpointId: string | null;
  readonly validation: "strict" | "lenient";
  readonly acknowledgement: "none" | "contrl";
  readonly settings: Readonly<Record<string, unknown>>;
  readonly enabled: boolean;
  readonly mappings: readonly FlowMapping[];
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** What decides which flow handles a message: where it came from. */
export interface RoutedMessage {
  readonly environment: string;
  readonly direction: "inbound" | "outbound";
  readonly partnerId: string | null;
  readonly endpointId: string | null;
}

/** What makes a flow unique in its environment: one flow decides for a given message. */
export function flowKey(
  flow: Pick<
    Flow,
    "partnerId" | "direction" | "messageType" | "messageVersion" | "associationCode"
  >,
): string {
  return JSON.stringify([
    flow.partnerId,
    flow.direction,
    flow.messageType,
    flow.messageVersion,
    flow.associationCode,
  ]);
}

/** The name of the endpoint an inbound flow sends its CONTRLs to (#452), when its settings say it. */
export const contrlEndpointOf = ({
  direction,
  acknowledgement,
  settings,
}: Flow): string | undefined => {
  if (direction !== "inbound" || acknowledgement !== "contrl") return undefined;
  const acknowledgements = settings["acknowledgements"];
  const named =
    typeof acknowledgements === "object" && acknowledgements !== null
      ? (acknowledgements as Record<string, unknown>)["endpoint"]
      : undefined;
  return typeof named === "string" && named !== "" ? named : undefined;
};
