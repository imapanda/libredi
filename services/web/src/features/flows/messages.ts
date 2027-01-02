import { useCallback } from "react";
import { format, type Language, useI18n, type Values } from "../../i18n/i18n.tsx";
import { flowsFr } from "./messages.fr.ts";

/*
 * The texts of the form of a flow (#734), kept with the feature; the French ones are in
 * messages.fr.ts. The rules of src/i18n apply (src/i18n/catalogs.test.ts), and messages.test.ts
 * checks that each text is used.
 */

export const flowsEn = {
  "flowForm.edit": "Change the flow “{name}”",
  "flowForm.change": "Change",
  "flowForm.fixed":
    "{partner}, {direction}, {message}. None of them changes: create another flow for another message.",
  "flowForm.chain": "Mappings, in the order they run",
  "flowForm.chainHint":
    "A file of a partner needs one mapping, from EDIFACT to the canonical document. A file of the ERP needs two: from its file to the canonical document, then to EDIFACT.",
  "flowForm.step": "Mapping {number}",
  "flowForm.addStep": "Add a mapping",
  "flowForm.removeStep": "Remove",
  "flowForm.removeStepLabel": "Remove mapping {number}",
  "flowForm.format": "ERP format (YAML or JSON)",
  "flowForm.formatHint":
    "The layout of the ERP's file: CSV, fixed width, JSON or XML. It is the format file of a flow's folder (contracts/erp-formats).",
  "flowForm.formatFile": "Take it from a file",
  "flowForm.envelope": "Envelope of the interchanges (UNB)",
  "flowForm.syntax": "Character set",
  "flowForm.syntaxVersion": "Syntax version",
  "flowForm.sender": "Sender: your identifier",
  "flowForm.senderQualifier": "Qualifier of the sender",
  "flowForm.recipient": "Recipient: the partner's identifier",
  "flowForm.recipientQualifier": "Qualifier of the recipient",
  "flowForm.lineBreak": "After each segment",
  "flowForm.lineBreak.none": "Nothing",
  "flowForm.lineBreak.lf": "A line feed (LF)",
  "flowForm.lineBreak.crlf": "A carriage return and a line feed (CRLF)",
  "flowForm.acknowledgements": "Endpoint the CONTRLs go to",
  "flowForm.chooseEndpoint": "Choose an endpoint",
  "flowForm.needs": "The worker cannot run this flow yet:",
  "flowForm.need.mapping": "it has no mapping",
  "flowForm.need.version": "its message version is not a directory such as D.96A",
  "flowForm.need.format": "it has no ERP format",
  "flowForm.need.formatRead":
    "it reads the ERP's files, and its JSON or XML format has no fields or records to say what they hold",
  "flowForm.need.source":
    "it has no source endpoint: a file of the ERP finds its flow by the endpoint it comes through",
  "flowForm.need.destination": "it has no destination endpoint",
  "flowForm.need.destinationName":
    "the name of its destination endpoint is not one the connectors take: lowercase letters, digits, dots, dashes and underscores",
  "flowForm.need.envelope": "it has no envelope: the sender and the recipient of its interchanges",
  "flowForm.need.acknowledgements": "it sends CONTRLs, and has no endpoint for them",
  "flowForm.need.acknowledgementName":
    "the name of the endpoint of its CONTRLs is not one the connectors take: lowercase letters, digits, dots, dashes and underscores",
  "flowForm.need.parties": "the parties it expects (settings.parties) are not valid",
  "flowForm.problem.formatYaml": "The ERP format is not valid YAML or JSON.",
  "flowForm.problem.formatKind":
    "The ERP format does not say what it is: format is csv, fixed-width, json or xml.",
} as const;

export type FlowsKey = keyof typeof flowsEn;
export type FlowsMessages = Record<FlowsKey, string>;

export const FLOWS_MESSAGES: Record<Language, FlowsMessages> = { en: flowsEn, fr: flowsFr };

export type FlowsTranslate = (key: FlowsKey, values?: Values) => string;

/** The texts of the form of a flow, in the language of the console. */
export function useFlowsText(): FlowsTranslate {
  const { language } = useI18n();
  return useCallback(
    (key, values) => format(FLOWS_MESSAGES[language][key], values, language),
    [language],
  );
}
