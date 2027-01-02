import type { Components } from "@libredi/contracts/api";
import { partiesOf } from "@libredi/edifact";
import { parse, stringify } from "yaml";

/*
 * A flow between the api's record and the form (#734). Besides its columns, a flow keeps in
 * `settings` what the worker needs that no column says (contracts/flow, "In the database"): the ERP
 * format, the envelope of an outbound flow, the endpoint of the CONTRLs. Without them the worker
 * fails every message of the flow (FLOW_NOT_CONFIGURED), so the form asks for them, and the list
 * says what a flow still needs. Settings the form does not know are kept as they are.
 */

export type Flow = Components["schemas"]["Flow"];
type Settings = Flow["settings"];

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

/** What the connectors take as the name of an endpoint (contracts/jobs, transport.deliver). */
const ENDPOINT_NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;
/** After each segment of what is sent; absent is none. */
const LINE_BREAKS = [undefined, "none", "lf", "crlf"] as const;
const FORMATS = ["csv", "fixed-width", "json", "xml"] as const;

/**
 * What a flow needs and does not have: as the worker's `flowOfRecord` says it, and the source of a
 * flow of the ERP's files, by which the intake finds their flow.
 */
export const FLOW_NEEDS = [
  "mapping",
  "version",
  "format",
  "formatRead",
  "source",
  "destination",
  "destinationName",
  "envelope",
  "acknowledgements",
  "acknowledgementName",
  "parties",
] as const;
export type FlowNeed = (typeof FLOW_NEEDS)[number];

/** What a flow needs before the worker can run it; nothing when it has everything. */
export function needsOf(
  flow: Pick<
    Flow,
    | "environment"
    | "direction"
    | "messageVersion"
    | "acknowledgement"
    | "sourceEndpointId"
    | "destinationEndpointId"
    | "settings"
    | "mappings"
  >,
  /** The name of an endpoint; undefined while the endpoints are not known. */
  endpointName: (id: string) => string | undefined,
): FlowNeed[] {
  const { settings } = flow;
  const outbound = flow.direction === "outbound";
  const format = isObject(settings["format"]) ? settings["format"] : {};
  const kind = format["format"];
  const envelope = settings["envelope"];
  const party = (value: unknown) => isObject(value) && textOf(value["id"]) !== "";
  const destination =
    flow.destinationEndpointId === null ? undefined : endpointName(flow.destinationEndpointId);
  const acknowledgements = settings["acknowledgements"];
  const contrl = !outbound && flow.acknowledgement === "contrl";
  const contrlTo = isObject(acknowledgements) ? textOf(acknowledgements["endpoint"]) : "";
  const missing: Record<FlowNeed, boolean> = {
    mapping: flow.mappings.length === 0,
    version: !/^[A-Z0-9]{1,3}\.?[0-9]{2}[A-Z]$/.test(flow.messageVersion),
    format: !FORMATS.some((known) => known === kind),
    // The worker writes all four to the ERP. It reads JSON and XML only as their format describes them.
    formatRead:
      outbound &&
      (kind === "json" || kind === "xml") &&
      format["fields"] === undefined &&
      format["records"] === undefined,
    // A partner's file finds its flow by the partner; one of the ERP, by its endpoint only.
    source: outbound && flow.sourceEndpointId === null,
    destination: flow.destinationEndpointId === null,
    destinationName: destination !== undefined && !ENDPOINT_NAME.test(destination),
    envelope:
      outbound &&
      !(
        isObject(envelope) &&
        isObject(envelope["syntax"]) &&
        typeof envelope["syntax"]["identifier"] === "string" &&
        typeof envelope["syntax"]["version"] === "number" &&
        LINE_BREAKS.some((known) => known === envelope["lineBreak"]) &&
        party(envelope["sender"]) &&
        party(envelope["recipient"])
      ),
    acknowledgements: contrl && contrlTo === "",
    acknowledgementName: contrl && contrlTo !== "" && !ENDPOINT_NAME.test(contrlTo),
    parties: partiesOf(settings, flow.environment).problem !== undefined,
  };
  return FLOW_NEEDS.filter((need) => missing[need]);
}

/** A flow as it is typed: every value is text until it is saved. */
export interface FlowDraft {
  readonly partnerId: string;
  readonly name: string;
  readonly direction: Flow["direction"];
  readonly messageType: string;
  readonly messageVersion: string;
  readonly associationCode: string;
  readonly acknowledgement: Flow["acknowledgement"];
  /** The name of the endpoint the CONTRLs go to. */
  readonly acknowledgementEndpoint: string;
  readonly sourceEndpointId: string;
  readonly destinationEndpointId: string;
  /** The chain, in the order the worker runs it. */
  readonly mappings: readonly { readonly mappingId: string; readonly version: string }[];
  /** The ERP format, in YAML (JSON is YAML too). */
  readonly format: string;
  readonly syntaxIdentifier: string;
  readonly syntaxVersion: string;
  readonly senderId: string;
  readonly senderQualifier: string;
  readonly recipientId: string;
  readonly recipientQualifier: string;
  readonly lineBreak: string;
}

const EMPTY: FlowDraft = {
  partnerId: "",
  name: "",
  direction: "inbound",
  messageType: "ORDERS",
  messageVersion: "D.96A",
  associationCode: "",
  acknowledgement: "none",
  acknowledgementEndpoint: "",
  sourceEndpointId: "",
  destinationEndpointId: "",
  mappings: [{ mappingId: "", version: "" }],
  format: "",
  syntaxIdentifier: "UNOC",
  syntaxVersion: "3",
  senderId: "",
  senderQualifier: "14",
  recipientId: "",
  recipientQualifier: "14",
  lineBreak: "",
};

/** The form of a flow: a new one, or what an existing one has. */
export function flowDraft(flow: Flow | undefined): FlowDraft {
  if (flow === undefined) return EMPTY;
  const { settings } = flow;
  const envelope = isObject(settings["envelope"]) ? settings["envelope"] : undefined;
  const part = (name: string) => {
    const value = envelope?.[name];
    return isObject(value) ? value : {};
  };
  const syntax = part("syntax");
  const acknowledgements = settings["acknowledgements"];
  const qualifier = (party: Record<string, unknown>, blank: string) =>
    envelope === undefined ? blank : textOf(party["qualifier"]);
  return {
    partnerId: flow.partnerId,
    name: flow.name,
    direction: flow.direction,
    messageType: flow.messageType,
    messageVersion: flow.messageVersion,
    associationCode: flow.associationCode,
    acknowledgement: flow.acknowledgement,
    acknowledgementEndpoint: isObject(acknowledgements) ? textOf(acknowledgements["endpoint"]) : "",
    sourceEndpointId: flow.sourceEndpointId ?? "",
    destinationEndpointId: flow.destinationEndpointId ?? "",
    mappings: flow.mappings.map(({ mappingId, version }) => ({
      mappingId,
      version: String(version),
    })),
    format: isObject(settings["format"]) ? stringify(settings["format"]) : "",
    syntaxIdentifier: textOf(syntax["identifier"]) || EMPTY.syntaxIdentifier,
    syntaxVersion: Number(syntax["version"]) === 4 ? "4" : EMPTY.syntaxVersion,
    senderId: textOf(part("sender")["id"]),
    senderQualifier: qualifier(part("sender"), EMPTY.senderQualifier),
    recipientId: textOf(part("recipient")["id"]),
    recipientQualifier: qualifier(part("recipient"), EMPTY.recipientQualifier),
    // "none" is what an absent one means.
    lineBreak: textOf(envelope?.["lineBreak"]).replace("none", ""),
  };
}

/** Why the ERP format typed cannot be saved. */
export type FormatProblem = "formatYaml" | "formatKind";

/**
 * The settings to save: those of the flow (`before`), with what the form holds. The layout itself is
 * checked by the worker and the api; here, that it is a document of a format Libredi has.
 */
export function flowSettings(
  draft: FlowDraft,
  before: Settings,
): { readonly settings: Settings } | { readonly problem: FormatProblem } {
  const {
    format: oldFormat,
    envelope: oldEnvelope,
    acknowledgements: oldAcknowledgements,
    ...rest
  } = before;
  let format: unknown;
  if (isObject(oldFormat) && draft.format === stringify(oldFormat)) format = oldFormat;
  else if (draft.format.trim() !== "") {
    try {
      format = parse(draft.format);
    } catch {
      return { problem: "formatYaml" };
    }
    if (!isObject(format)) return { problem: "formatYaml" };
    const kind = format["format"];
    if (!FORMATS.some((known) => known === kind)) return { problem: "formatKind" };
  }
  const old = isObject(oldEnvelope) ? oldEnvelope : {};
  const party = (name: string, id: string, qualifier: string) => {
    const { qualifier: _before, ...others } = isObject(old[name]) ? old[name] : {};
    const given = qualifier.trim() === "" ? {} : { qualifier: qualifier.trim() };
    return { ...others, id: id.trim(), ...given };
  };
  const { lineBreak: _before, ...oldRest } = old;
  const outbound =
    draft.direction === "outbound" &&
    (draft.senderId.trim() !== "" || draft.recipientId.trim() !== "");
  const contrl =
    draft.direction === "inbound" &&
    draft.acknowledgement === "contrl" &&
    draft.acknowledgementEndpoint !== "";
  return {
    settings: {
      ...rest,
      ...(format === undefined ? {} : { format }),
      ...(outbound
        ? {
            envelope: {
              ...oldRest,
              syntax: {
                ...(isObject(old["syntax"]) ? old["syntax"] : {}),
                identifier: draft.syntaxIdentifier,
                version: Number(draft.syntaxVersion),
              },
              sender: party("sender", draft.senderId, draft.senderQualifier),
              recipient: party("recipient", draft.recipientId, draft.recipientQualifier),
              ...(draft.lineBreak === "" ? {} : { lineBreak: draft.lineBreak }),
            },
          }
        : draft.direction === "inbound" && oldEnvelope !== undefined
          ? { envelope: oldEnvelope }
          : {}),
      ...(contrl
        ? {
            acknowledgements: {
              ...(isObject(oldAcknowledgements) ? oldAcknowledgements : {}),
              endpoint: draft.acknowledgementEndpoint,
            },
          }
        : // Read by nothing then, and there for the day the CONTRLs are turned on again.
          oldAcknowledgements === undefined
          ? {}
          : { acknowledgements: oldAcknowledgements }),
    } as Settings,
  };
}

/** The longest chain the api takes. */
export const MOST_MAPPINGS = 10;
type Chain = Components["schemas"]["NewFlow"]["mappings"];

/** What both the creation and the change of a flow send, but the settings. */
export const flowFields = (draft: FlowDraft) => ({
  name: draft.name.trim(),
  acknowledgement: draft.acknowledgement,
  sourceEndpointId: draft.sourceEndpointId === "" ? null : draft.sourceEndpointId,
  destinationEndpointId: draft.destinationEndpointId === "" ? null : draft.destinationEndpointId,
  mappings: draft.mappings
    .filter(({ mappingId }) => mappingId !== "")
    // The contract types a chain as a tuple of each length, up to the one the form stops at.
    .map(({ mappingId, version }) => ({ mappingId, version: Number(version) })) as Chain,
});
