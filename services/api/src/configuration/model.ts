/** The configuration of an instance, as the data model of PR #237 (0002_configuration.sql). */

export interface Environment {
  readonly key: string;
  readonly name: string;
  readonly isProduction: boolean;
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

export interface Partner {
  readonly id: string;
  readonly name: string;
  readonly active: boolean;
  readonly identifiers: readonly PartnerIdentifier[];
  readonly createdAt: Date;
  readonly updatedAt: Date;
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

export interface MappingVersion {
  readonly mappingId: string;
  readonly version: number;
  readonly status: MappingStatus;
  readonly sha256: string;
  readonly document: Readonly<Record<string, unknown>>;
  readonly createdAt: Date;
  readonly promotedAt: Date | null;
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
