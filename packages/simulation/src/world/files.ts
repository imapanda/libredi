import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { acknowledge } from "@libredi/edifact";
import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
import { parse } from "yaml";
import type { FlowRow, VersionRow } from "../postgres/schema.ts";

/*
 * The files that go through a run, and the flows they go through: those of examples/flows, with
 * fictitious orders and order confirmations made for each run.
 */

const repository = new URL("../../../../", import.meta.url);
const yaml = (path: string) =>
  parse(readFileSync(new URL(`examples/flows/${path}`, repository), "utf8")) as Record<
    string,
    unknown
  >;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const textOf = (bytes: Uint8Array): string => decoder.decode(bytes);
export const sha256Of = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

/** The supplier, who runs Libredi: fictitious, as every identifier here. */
export const OWN_ID = "9520000000035";

export const registries = corpusRegistries;

const ordersMapping = yaml("orders-to-csv/orders.mapping.yaml");
const ordersFormat = yaml("orders-to-csv/orders.csv.yaml");
const confirmationMapping = yaml("csv-to-ordrsp/order-confirmation.mapping.yaml");
const ordrspMapping = yaml("csv-to-ordrsp/ordrsp.mapping.yaml");
const confirmationFormat = yaml("csv-to-ordrsp/order-confirmation.csv.yaml");
const ordrspEnvelope = yaml("csv-to-ordrsp/flow.yaml")["envelope"] as Record<string, unknown>;

/**
 * A version of the orders' mapping that someone promotes during a run: the same, but that it says
 * the orders are in dollars. What it mapped can then be told from what the first one did.
 */
export const secondOrdersVersion: VersionRow = {
  id: "4",
  mappingId: "1",
  name: String(ordersMapping["name"]),
  version: 2,
  status: "promoted",
  document: {
    ...ordersMapping,
    fields: { ...(ordersMapping["fields"] as object), currency: { expression: '"USD"' } },
  },
};

/** The version that mapped an order, by what its CSV says. */
export const versionOfCsv = (bytes: Uint8Array): string =>
  textOf(bytes).includes(";USD;") ? secondOrdersVersion.id : "1";

/** The mapping versions, as the api stores them once promoted. */
export const mappingVersions: readonly VersionRow[] = [
  ordersMapping,
  confirmationMapping,
  ordrspMapping,
].map((document, i) => ({
  id: String(i + 1),
  mappingId: String(i + 1),
  name: String(document["name"]),
  version: 1,
  status: "promoted",
  document,
}));

/** Orders in EDIFACT to the CSV of the ERP, answered by a CONTRL when the partner asks. */
export const ordersFlow = (
  of: Pick<
    FlowRow,
    "id" | "environment" | "partnerId" | "sourceEndpointId" | "destinationEndpointId"
  >,
  acknowledgementEndpoint: string,
): FlowRow => ({
  ...of,
  direction: "inbound",
  messageType: "ORDERS",
  messageVersion: "D.96A",
  associationCode: "",
  acknowledgement: "contrl",
  settings: { format: ordersFormat, acknowledgements: { endpoint: acknowledgementEndpoint } },
  versionIds: ["1"],
});

/** Order confirmations of the ERP, in CSV, to ORDRSP interchanges. */
export const confirmationsFlow = (
  of: Pick<
    FlowRow,
    "id" | "environment" | "partnerId" | "sourceEndpointId" | "destinationEndpointId"
  >,
  recipient: string,
): FlowRow => ({
  ...of,
  direction: "outbound",
  messageType: "ORDRSP",
  messageVersion: "D.96A",
  associationCode: "EAN008",
  acknowledgement: "none",
  settings: {
    format: confirmationFormat,
    envelope: { ...ordrspEnvelope, recipient: { id: recipient, qualifier: "14" } },
  },
  versionIds: ["2", "3"],
});

/** What the validation says of a damaged file: a segment count that is not the one received. */
export const DAMAGE = "UNT_COUNT_MISMATCH";

/** An interchange of ORDERS: one message per order number, one line each. */
export function ordersFile(order: {
  readonly sender: string;
  readonly reference: string;
  readonly numbers: readonly string[];
  /** Asks for a CONTRL (UNB 0031). */
  readonly acknowledge: boolean;
  /** Counts one segment too many, which the validation refuses. */
  readonly damaged?: boolean;
}): Uint8Array {
  const messages = order.numbers.map((number, i) => {
    const segments = [
      `UNH+${i + 1}+ORDERS:D:96A:UN:LBR001'`,
      `BGM+220+${number}+9'`,
      "DTM+137:20301016:102'",
      "DTM+2:20301022:102'",
      `NAD+BY+${order.sender}::9'`,
      `NAD+SU+${OWN_ID}::9'`,
      `NAD+DP+${order.sender}::9'`,
      "CUX+2:EUR:9'",
      "LIN+1++9520000010010:EN'",
      `QTY+21:${i + 1}:PCE'`,
      "PRI+AAA:1.00'",
      "UNS+S'",
      "CNT+2:1'",
    ];
    const count = segments.length + 1 + (order.damaged === true ? 1 : 0);
    return [...segments, `UNT+${count}+${i + 1}'`].join("\n");
  });
  const asks = order.acknowledge ? "++++1" : "";
  return encoder.encode(
    [
      "UNA:+.? '",
      `UNB+UNOA:3+${order.sender}:14+${OWN_ID}:14+301016:0830+${order.reference}${asks}'`,
      ...messages,
      `UNZ+${order.numbers.length}+${order.reference}'`,
      "",
    ].join("\n"),
  );
}

/** The same interchange in other bytes: lines ended as Windows does, as a gateway may rewrite. */
export const rewritten = (file: Uint8Array): Uint8Array =>
  encoder.encode(textOf(file).replaceAll("\n", "\r\n"));

/** The file the ERP writes to confirm an order. */
export const confirmationFile = (number: string, buyer: string): Uint8Array =>
  encoder.encode(
    [
      "CONFIRMATION_NO;CONFIRMATION_DATE;DELIVERY_DATE;ORDER_NO;BUYER_GLN;SUPPLIER_GLN;LINE;GTIN;STATUS_CODE;ORDERED_QTY;CONFIRMED_QTY;UNIT;UNIT_PRICE",
      `${number};2030-10-16;2030-10-24;PO-${number};${buyer};${OWN_ID};1;9520000010010;A;12;12;ST;1,00`,
      "",
    ].join("\r\n"),
  );

/** What an interchange that reached a partner is: its reference, and what it says. */
export interface Received {
  readonly reference: string;
  readonly type: string;
  /** ORDRSP: the numbers of the confirmations. */
  readonly documents: readonly string[];
  /** CONTRL: the interchange it answers, and whether it is accepted. */
  readonly answers?: { readonly reference: string; readonly accepted: boolean };
}

/** Read with a few regular expressions, on purpose: not with the code under test. */
export function readInterchange(bytes: Uint8Array): Received {
  const file = textOf(bytes).replaceAll(/[\r\n]/g, "");
  const reference = /UNB\+[^+]*\+[^+]*\+[^+]*\+[^+]*\+([^+']+)/.exec(file)?.[1] ?? "";
  const type = /UNH\+[^+]*\+([A-Z]+)/.exec(file)?.[1] ?? "";
  const documents = [...file.matchAll(/BGM\+[^+]*\+([^+']+)/g)].map((match) => match[1] as string);
  const answer = /UCI\+([^+']+)\+[^+']*\+[^+']*\+(\d)/.exec(file);
  return {
    reference,
    type,
    documents,
    ...(answer === null
      ? {}
      : { answers: { reference: answer[1] as string, accepted: answer[2] !== "4" } }),
  };
}

/** The order numbers of a CSV file of the ERP. */
export const ordersOfCsv = (bytes: Uint8Array): string[] =>
  textOf(bytes)
    .split("\r\n")
    .map((line) => line.replace(/^﻿/, "").split(";"))
    .filter((columns) => columns[0] === "H")
    .map((columns) => columns[3] as string);

/** A CONTRL followed by an interchange of orders, in one file. */
export const mixed = (contrl: Uint8Array, sender: string, reference: string): Uint8Array =>
  encoder.encode(
    textOf(contrl) +
      textOf(ordersFile({ sender, reference, numbers: [reference], acknowledge: false })),
  );

/** The CONTRL a partner sends back for an interchange it received. */
export function partnerContrl(
  interchange: Uint8Array,
  reference: string,
  rejected = false,
): Uint8Array {
  const { interchanges } = acknowledge(interchange, {
    reference,
    always: true,
    rejected,
    validate: { registries: [...registries] },
    now: new Date(),
  });
  const contrl = interchanges[0]?.contrl;
  if (contrl == null) throw new Error("the interchange cannot be acknowledged");
  return contrl;
}
