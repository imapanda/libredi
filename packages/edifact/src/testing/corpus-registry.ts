import type { DataElementView, NodeView, PositionView, RegistryView } from "../registry.ts";

/*
 * Two hand-written registries for the tests, one for each directory of the sample corpus (D.96A
 * and D.01B), with just the segments the corpus uses. They are NOT the UN/EDIFACT directories and
 * are not derived from them: the names are invented ("Test ..."), the lengths and the structures
 * are the least that makes the 24 valid samples valid and the invalid ones invalid, and the one
 * code list has the three codes the corpus uses. Real registries are generated on the operator's
 * machine and never committed (ADR 7); a test that needs one reads it from a path the developer
 * gives (see registry.real.test.ts).
 *
 * The tags of data elements, composites and segments are the identifiers that ISO 9735 and the
 * corpus use, because the positions of an error are given in them. So are, for each directory,
 * the group numbers of the messages and whether a position is a simple element or a composite
 * (ADR 7, as decided on 2026-12-04): a mapping names them in its paths (`SG25.LIN.e1`, `BGM.e2`),
 * so a reference flow tested against this registry must also run against the real directory.
 * Names, lengths, repetitions and codes stay invented.
 */

const element = (
  name: string,
  type: DataElementView["type"],
  min: number,
  max: number,
  codeList?: string,
): DataElementView => ({
  name: `Test ${name}`,
  type,
  minLength: min,
  maxLength: max,
  ...(codeList === undefined ? {} : { codeList }),
});

const M = (ref: string, maxOccurs?: number): PositionView => ({
  ref,
  status: "M",
  ...(maxOccurs === undefined ? {} : { maxOccurs }),
});
const C = (ref: string, maxOccurs?: number): PositionView => ({
  ref,
  status: "C",
  ...(maxOccurs === undefined ? {} : { maxOccurs }),
});

const seg = (tag: string, status: "M" | "C", maxOccurs = 1): NodeView => ({
  kind: "segment",
  tag,
  status,
  maxOccurs,
});
const group = (
  id: string,
  trigger: string,
  maxOccurs: number,
  nodes: NodeView[] = [],
): NodeView => ({ kind: "group", id, status: "C", maxOccurs, trigger: { tag: trigger }, nodes });

// Every length is invented and uniform, an 1..35 and n 1..15, with three exceptions: 4440, an
// invented 1..50, as the free text of the samples has up to 45 characters; 1082, whose n..6 the sample invalid-data-type
// expects in its error; and 3035, whose an..3 a test of overrides.test.ts needs to find a code too
// long. Positions that the samples leave empty before one they fill take the invented element
// 0000, which no UN/EDIFACT element has.
const AN = 35;
const N = 15;
// Every repetition is invented and uniform: 9 for a segment, 99 for a group.
const SEGMENTS = 9;
const GROUPS = 99;
// Of the lines of an invoice: one of a long invoice has more than the others need.
const LINES = 9999;

const dataElements: Record<string, DataElementView> = {
  "0000": element("position left empty", "an", 1, AN),
  "0081": element("section code", "a", 1, AN),
  "1001": element("document name code", "an", 1, AN),
  "1004": element("document identifier", "an", 1, AN),
  "1082": element("line number", "n", 1, 6),
  "1153": element("reference qualifier", "an", 1, AN),
  "1154": element("reference number", "an", 1, AN),
  "1225": element("message function", "an", 1, AN),
  "1229": element("action", "an", 1, AN),
  "2005": element("date qualifier", "an", 1, AN),
  "2379": element("date format", "an", 1, AN),
  "2380": element("date value", "an", 1, AN),
  "3035": element("party qualifier", "an", 1, 3, "3035"),
  "3036": element("party name", "an", 1, AN),
  "3039": element("party identifier", "an", 1, AN),
  "3042": element("street line", "an", 1, AN),
  "3055": element("responsible agency", "an", 1, AN),
  "3139": element("contact function", "an", 1, AN),
  "3148": element("communication number", "an", 1, AN),
  "3155": element("communication channel", "an", 1, AN),
  "3164": element("city", "an", 1, AN),
  "3207": element("country", "an", 1, AN),
  "3227": element("place qualifier", "an", 1, AN),
  "3251": element("postal code", "an", 1, AN),
  "3412": element("contact name", "an", 1, AN),
  "3413": element("contact code", "an", 1, AN),
  "3453": element("language", "an", 1, AN),
  "4221": element("discrepancy", "an", 1, AN),
  "4017": element("schedule status", "an", 1, AN),
  "4233": element("marking instruction", "an", 1, AN),
  "4279": element("payment terms type", "an", 1, AN),
  "4347": element("product identification function", "an", 1, AN),
  "4440": element("free text", "an", 1, 50),
  "4451": element("text subject", "an", 1, AN),
  "5004": element("amount", "n", 1, N),
  "5025": element("amount qualifier", "an", 1, AN),
  "5118": element("price", "n", 1, N),
  "5125": element("price qualifier", "an", 1, AN),
  "5153": element("tax type", "an", 1, AN),
  // Text in both directories: a partner may write its rate with a comma.
  "5278": element("tax rate", "an", 1, AN),
  "5283": element("duty function", "an", 1, AN),
  "5463": element("allowance or charge", "an", 1, AN),
  "5284": element("price basis", "n", 1, N),
  "5305": element("tax category", "an", 1, AN),
  "5375": element("price type", "an", 1, AN),
  "5387": element("price type qualifier", "an", 1, AN),
  "6060": element("quantity", "an", 1, AN),
  "6063": element("quantity qualifier", "an", 1, AN),
  "6064": element("quantity variance", "n", 1, N),
  "6066": element("control value", "an", 1, AN),
  "6069": element("control qualifier", "an", 1, AN),
  "6343": element("currency type", "an", 1, AN),
  "6345": element("currency", "an", 1, AN),
  "6347": element("currency usage", "an", 1, AN),
  "6411": element("unit", "an", 1, AN),
  "7160": element("special service", "an", 1, AN),
  "7008": element("item description", "an", 1, AN),
  "7065": element("packaging type", "an", 1, AN),
  "7077": element("description format", "an", 1, AN),
  "7140": element("item number", "an", 1, AN),
  "7143": element("item number type", "an", 1, AN),
  "7164": element("hierarchical identifier", "an", 1, AN),
  "7166": element("hierarchical parent", "an", 1, AN),
  "7224": element("package count", "n", 1, N),
  "7402": element("identity number", "an", 1, AN),
  "7405": element("identity type", "an", 1, AN),
};

// Only the components the samples fill, up to the last one they fill.
const composites: RegistryView["composites"] = {
  C002: { name: "Test document name", components: [C("1001")] },
  C056: { name: "Test contact", components: [C("3413"), C("3412")] },
  C059: { name: "Test street", components: [M("3042"), C("3042"), C("3042"), C("3042")] },
  C076: { name: "Test communication contact", components: [M("3148"), M("3155")] },
  C080: {
    name: "Test party name",
    components: [M("3036"), C("3036"), C("3036"), C("3036"), C("3036")],
  },
  C082: { name: "Test party identification", components: [M("3039"), C("0000"), C("3055")] },
  C106: { name: "Test document identification", components: [C("1004")] },
  C108: {
    name: "Test text literal",
    components: [M("4440"), C("4440"), C("4440"), C("4440"), C("4440")],
  },
  C186: { name: "Test quantity details", components: [M("6063"), M("6060"), C("6411")] },
  C202: { name: "Test package type", components: [C("7065")] },
  C208: { name: "Test identity numbers", components: [M("7402"), C("7402")] },
  C214: { name: "Test service", components: [C("0000"), C("0000"), C("0000"), C("7160")] },
  C212: { name: "Test item number identification", components: [C("7140"), C("7143")] },
  C270: { name: "Test control", components: [M("6069"), C("6066")] },
  C273: {
    name: "Test item description",
    components: [C("0000"), C("0000"), C("0000"), C("7008"), C("7008")],
  },
  C279: { name: "Test quantity variance", components: [M("6064"), C("6063")] },
  C504: { name: "Test currency details", components: [M("6347"), C("6345"), C("6343")] },
  C506: { name: "Test reference", components: [M("1153"), C("1154")] },
  C507: { name: "Test date and time", components: [M("2005"), C("2380"), C("2379")] },
  C241: { name: "Test tax type", components: [C("5153")] },
  // The INVOIC fixture sends the rate as the fourth component; the three before it stay empty.
  C243: { name: "Test tax rate", components: [C("0000"), C("0000"), C("0000"), C("5278")] },
  C509: {
    name: "Test price information",
    components: [M("5125"), C("5118"), C("5375"), C("5387"), C("5284"), C("6411")],
  },
  C516: { name: "Test monetary amount", components: [M("5025"), C("5004"), C("6345")] },
};

type Release = "96A" | "01B";

// Only the elements the samples fill, up to the last one they fill.
const segments = (release: Release): RegistryView["segments"] => ({
  ALC: {
    name: "Test allowance or charge",
    elements: [M("5463"), C("0000"), C("0000"), C("0000"), C("C214")],
  },
  BGM: {
    name: "Test beginning of message",
    // The document number: a simple element in D.96A, a composite from D.97A on.
    elements: [C("C002"), C(release === "96A" ? "1004" : "C106"), C("1225")],
  },
  CNT: { name: "Test control total", elements: [M("C270")] },
  // The communication number may repeat, as in D.01B: the syntax 4 sample repeats it.
  COM: { name: "Test communication", elements: [M("C076", SEGMENTS)] },
  CPS: { name: "Test hierarchy", elements: [M("7164"), C("7166")] },
  CTA: { name: "Test contact", elements: [C("3139"), C("C056")] },
  CUX: { name: "Test currencies", elements: [C("C504")] },
  DTM: { name: "Test date", elements: [M("C507")] },
  FTX: {
    name: "Test free text",
    elements: [M("4451"), C("0000"), C("0000"), C("C108"), C("3453")],
  },
  GIN: { name: "Test identity", elements: [M("7405"), M("C208"), C("C208")] },
  IMD: { name: "Test item description", elements: [C("7077"), C("0000"), C("C273")] },
  LOC: { name: "Test place", elements: [M("3227")] },
  SCC: { name: "Test schedule", elements: [M("4017")] },
  LIN: { name: "Test line", elements: [C("1082"), C("1229"), C("C212")] },
  MOA: { name: "Test monetary amount", elements: [M("C516")] },
  NAD: {
    name: "Test party",
    elements: [
      C("3035"),
      C("C082"),
      C("0000"),
      C("C080"),
      C("C059"),
      C("3164"),
      C("0000"),
      C("3251"),
      C("3207"),
    ],
  },
  PAC: { name: "Test package", elements: [C("7224"), C("0000"), C("C202")] },
  PAT: { name: "Test payment terms", elements: [M("4279")] },
  PCI: { name: "Test marking", elements: [C("4233")] },
  PIA: { name: "Test additional product id", elements: [M("4347"), M("C212"), C("C212")] },
  PRI: { name: "Test price", elements: [C("C509")] },
  QTY: { name: "Test quantity", elements: [M("C186")] },
  QVR: { name: "Test quantity variances", elements: [C("C279"), C("4221")] },
  RFF: { name: "Test reference", elements: [M("C506")] },
  TAX: {
    name: "Test duty or tax",
    elements: [M("5283"), C("C241"), C("0000"), C("0000"), C("C243"), C("5305")],
  },
  UNS: { name: "Test section control", elements: [M("0081")] },
});

const codeLists: RegistryView["codeLists"] = {
  "3035": {
    closed: true,
    codes: {
      BY: { name: "Test buyer" },
      DP: { name: "Test delivery party" },
      IV: { name: "Test invoicee" },
      SF: { name: "Test ship from" },
      SU: { name: "Test supplier" },
    },
  },
};

const header = [seg("BGM", "M"), seg("DTM", "C", SEGMENTS)];
const parties = (nad: string, rff: string) => [
  group(nad, "NAD", GROUPS, [group(rff, "RFF", GROUPS)]),
];
// In an ORDERS, a party may give a contact and its communication numbers (CTA, COM), as the
// directories have them.
const orderParties = [
  group("SG2", "NAD", GROUPS, [
    group("SG3", "RFF", GROUPS),
    group("SG5", "CTA", GROUPS, [seg("COM", "C", SEGMENTS)]),
  ]),
];
const trailer = [seg("UNS", "M"), seg("CNT", "C", SEGMENTS)];

// The group numbers are those of each directory, as a mapping names them in its paths: SG25 and
// SG28 for the line and its price in the ORDERS of D.96A, SG28 and SG32 in that of D.01B, and so on.
const messages = (release: Release): RegistryView["messages"] => {
  const d96a = release === "96A";
  return {
    ORDERS: {
      nodes: [
        ...header,
        seg("FTX", "C", SEGMENTS),
        group("SG1", "RFF", GROUPS, [seg("DTM", "C", SEGMENTS)]),
        ...orderParties,
        group("SG7", "CUX", GROUPS, [seg("DTM", "C", SEGMENTS)]),
        // Allowances, places and schedules, which the reference flow of D.96A refuses in words.
        ...(d96a ? [group("SG18", "ALC", GROUPS, [group("SG21", "MOA", GROUPS)])] : []),
        group(d96a ? "SG25" : "SG28", "LIN", GROUPS, [
          seg("PIA", "C", SEGMENTS),
          seg("IMD", "C", SEGMENTS),
          seg("QTY", "C", SEGMENTS),
          seg("DTM", "C", SEGMENTS),
          group(d96a ? "SG28" : "SG32", "PRI", GROUPS),
          ...(d96a
            ? [
                group("SG33", "LOC", GROUPS, [seg("QTY", "C", SEGMENTS)]),
                group("SG39", "ALC", GROUPS, [group("SG42", "MOA", GROUPS)]),
                group("SG49", "SCC", GROUPS, [group("SG50", "QTY", GROUPS)]),
              ]
            : []),
        ]),
        ...trailer,
      ],
    },
    ORDRSP: {
      nodes: [
        ...header,
        group("SG1", "RFF", GROUPS, [seg("DTM", "C", SEGMENTS)]),
        ...parties("SG3", "SG4"),
        group("SG26", "LIN", GROUPS, [seg("QTY", "C", SEGMENTS), group("SG30", "PRI", GROUPS)]),
        ...trailer,
      ],
    },
    INVOIC: {
      nodes: [
        ...header,
        seg("FTX", "C", SEGMENTS),
        group("SG1", "RFF", GROUPS, [seg("DTM", "C", SEGMENTS)]),
        ...parties("SG2", "SG3"),
        group("SG7", "CUX", GROUPS, [seg("DTM", "C", SEGMENTS)]),
        group("SG8", "PAT", GROUPS, [seg("DTM", "C", SEGMENTS)]),
        group(d96a ? "SG15" : "SG16", "ALC", GROUPS, [
          group(d96a ? "SG19" : "SG20", "MOA", GROUPS),
          group(d96a ? "SG21" : "SG22", "TAX", GROUPS),
        ]),
        group(d96a ? "SG25" : "SG26", "LIN", LINES, [
          seg("PIA", "C", SEGMENTS),
          seg("IMD", "C", SEGMENTS),
          seg("QTY", "C", SEGMENTS),
          seg("FTX", "C", SEGMENTS),
          group(d96a ? "SG26" : "SG27", "MOA", GROUPS),
          group(d96a ? "SG28" : "SG29", "PRI", GROUPS),
          group(d96a ? "SG33" : "SG34", "TAX", GROUPS, [seg("MOA", "C", SEGMENTS)]),
          group(d96a ? "SG38" : "SG39", "ALC", GROUPS, [
            group(d96a ? "SG41" : "SG42", "MOA", GROUPS),
          ]),
        ]),
        ...trailer,
        group(d96a ? "SG48" : "SG50", "MOA", GROUPS),
        group(d96a ? "SG50" : "SG52", "TAX", GROUPS, [seg("MOA", "C", SEGMENTS)]),
      ],
    },
    DESADV: {
      nodes: [
        seg("BGM", "M"),
        seg("DTM", "C", SEGMENTS),
        group("SG1", "RFF", GROUPS),
        ...parties("SG2", "SG3"),
        // The free text of a DESADV is that of a level of the hierarchy, after its CPS.
        group("SG10", "CPS", GROUPS, [
          seg("FTX", "C", SEGMENTS),
          group("SG11", "PAC", GROUPS, [
            group("SG13", "PCI", GROUPS, [group(d96a ? "SG14" : "SG15", "GIN", GROUPS)]),
          ]),
          group(d96a ? "SG15" : "SG17", "LIN", GROUPS, [
            seg("QTY", "C", SEGMENTS),
            seg("GIN", "C", SEGMENTS),
          ]),
        ]),
        seg("CNT", "C", SEGMENTS),
      ],
    },
    RECADV: {
      nodes: [
        ...header,
        group("SG1", "RFF", GROUPS, [seg("DTM", "C", SEGMENTS)]),
        ...parties("SG4", "SG5"),
        group("SG16", "CPS", GROUPS, [
          group("SG17", "PAC", GROUPS, [
            group("SG18", "PCI", GROUPS, [group("SG20", "GIN", GROUPS)]),
          ]),
          group("SG22", "LIN", GROUPS, [
            seg("PIA", "C", SEGMENTS),
            seg("IMD", "C", SEGMENTS),
            seg("QTY", "C", SEGMENTS),
            seg("QVR", "C", SEGMENTS),
            group("SG26", "GIN", GROUPS),
          ]),
        ]),
        seg("CNT", "C", SEGMENTS),
      ],
    },
    ORDCHG: {
      nodes: [
        ...header,
        seg("FTX", "C", SEGMENTS),
        group("SG1", "RFF", GROUPS, [seg("DTM", "C", SEGMENTS)]),
        ...parties("SG3", "SG4"),
        group("SG8", "CUX", GROUPS, [seg("DTM", "C", SEGMENTS)]),
        group(d96a ? "SG26" : "SG27", "LIN", GROUPS, [
          seg("PIA", "C", SEGMENTS),
          seg("IMD", "C", SEGMENTS),
          seg("QTY", "C", SEGMENTS),
          seg("DTM", "C", SEGMENTS),
          seg("FTX", "C", SEGMENTS),
          group(d96a ? "SG30" : "SG32", "PRI", GROUPS),
        ]),
        ...trailer,
      ],
    },
  };
};

function registry(release: Release): RegistryView {
  return {
    directory: { agency: "UN", version: "D", release },
    dataElements,
    composites,
    segments: segments(release),
    codeLists,
    messages: messages(release),
  };
}

/** The registries of the two directories of the corpus. */
export const corpusRegistries: readonly RegistryView[] = [registry("96A"), registry("01B")];
