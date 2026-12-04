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
 * corpus use, because the positions of an error are given in them.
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
  "3164": element("city", "an", 1, AN),
  "3207": element("country", "an", 1, AN),
  "3251": element("postal code", "an", 1, AN),
  "3453": element("language", "an", 1, AN),
  "4233": element("marking instruction", "an", 1, AN),
  "4347": element("product identification function", "an", 1, AN),
  "4440": element("free text", "an", 1, 50),
  "4451": element("text subject", "an", 1, AN),
  "5118": element("price", "n", 1, N),
  "5125": element("price qualifier", "an", 1, AN),
  "5375": element("price type", "an", 1, AN),
  "6060": element("quantity", "an", 1, AN),
  "6063": element("quantity qualifier", "an", 1, AN),
  "6066": element("control value", "an", 1, AN),
  "6069": element("control qualifier", "an", 1, AN),
  "6343": element("currency type", "an", 1, AN),
  "6345": element("currency", "an", 1, AN),
  "6347": element("currency usage", "an", 1, AN),
  "6411": element("unit", "an", 1, AN),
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
  C059: { name: "Test street", components: [M("3042")] },
  C080: { name: "Test party name", components: [M("3036")] },
  C082: { name: "Test party identification", components: [M("3039"), C("0000"), C("3055")] },
  C106: { name: "Test document identification", components: [C("1004")] },
  C108: {
    name: "Test text literal",
    components: [M("4440"), C("4440"), C("4440"), C("4440")],
  },
  C186: { name: "Test quantity details", components: [M("6063"), M("6060"), C("6411")] },
  C202: { name: "Test package type", components: [C("7065")] },
  C208: { name: "Test identity numbers", components: [M("7402")] },
  C212: { name: "Test item number identification", components: [C("7140"), C("7143")] },
  C270: { name: "Test control", components: [M("6069"), C("6066")] },
  C273: {
    name: "Test item description",
    components: [C("0000"), C("0000"), C("0000"), C("7008")],
  },
  C504: { name: "Test currency details", components: [M("6347"), C("6345"), C("6343")] },
  C506: { name: "Test reference", components: [M("1153"), C("1154")] },
  C507: { name: "Test date and time", components: [M("2005"), C("2380"), C("2379")] },
  C509: { name: "Test price information", components: [M("5125"), C("5118"), C("5375")] },
};

// Only the elements the samples fill, up to the last one they fill.
const segments = (repeatedText: number): RegistryView["segments"] => ({
  BGM: { name: "Test beginning of message", elements: [C("C002"), C("C106"), C("1225")] },
  CNT: { name: "Test control total", elements: [M("C270")] },
  CPS: { name: "Test hierarchy", elements: [M("7164"), C("7166")] },
  CUX: { name: "Test currencies", elements: [C("C504")] },
  DTM: { name: "Test date", elements: [M("C507")] },
  FTX: {
    name: "Test free text",
    elements: [M("4451"), C("0000"), C("0000"), C("C108", repeatedText), C("3453")],
  },
  GIN: { name: "Test identity", elements: [M("7405"), M("C208")] },
  IMD: { name: "Test item description", elements: [C("7077"), C("0000"), C("C273")] },
  LIN: { name: "Test line", elements: [C("1082"), C("1229"), C("C212")] },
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
  PCI: { name: "Test marking", elements: [C("4233")] },
  PIA: { name: "Test additional product id", elements: [M("4347"), M("C212")] },
  PRI: { name: "Test price", elements: [C("C509")] },
  QTY: { name: "Test quantity", elements: [M("C186")] },
  RFF: { name: "Test reference", elements: [M("C506")] },
  UNS: { name: "Test section control", elements: [M("0081")] },
});

const codeLists: RegistryView["codeLists"] = {
  "3035": {
    closed: true,
    codes: {
      BY: { name: "Test buyer" },
      DP: { name: "Test delivery party" },
      SU: { name: "Test supplier" },
    },
  },
};

// Every repetition is invented and uniform: 9 for a segment, 99 for a group.
const SEGMENTS = 9;
const GROUPS = 99;

const header = [seg("BGM", "M"), seg("DTM", "C", SEGMENTS)];
const parties = [group("SG2", "NAD", GROUPS, [group("SG3", "RFF", GROUPS)])];
const trailer = [seg("UNS", "M"), seg("CNT", "C", SEGMENTS)];

const messages: RegistryView["messages"] = {
  ORDERS: {
    nodes: [
      ...header,
      seg("FTX", "C", SEGMENTS),
      group("SG1", "RFF", GROUPS, [seg("DTM", "C", SEGMENTS)]),
      ...parties,
      group("SG7", "CUX", GROUPS, [seg("DTM", "C", SEGMENTS)]),
      group("SG28", "LIN", GROUPS, [
        seg("PIA", "C", SEGMENTS),
        seg("IMD", "C", SEGMENTS),
        seg("QTY", "C", SEGMENTS),
        seg("PRI", "C", SEGMENTS),
      ]),
      ...trailer,
    ],
  },
  ORDRSP: {
    nodes: [
      ...header,
      group("SG1", "RFF", GROUPS, [seg("DTM", "C", SEGMENTS)]),
      ...parties,
      group("SG27", "LIN", GROUPS, [seg("QTY", "C", SEGMENTS), seg("PRI", "C", SEGMENTS)]),
      ...trailer,
    ],
  },
  DESADV: {
    nodes: [
      seg("BGM", "M"),
      seg("DTM", "C", SEGMENTS),
      seg("FTX", "C", SEGMENTS),
      group("SG1", "RFF", GROUPS),
      ...parties,
      group("SG10", "CPS", GROUPS, [
        group("SG11", "PAC", GROUPS, [group("SG13", "PCI", GROUPS, [seg("GIN", "C", SEGMENTS)])]),
        group("SG15", "LIN", GROUPS, [seg("QTY", "C", SEGMENTS), seg("GIN", "C", SEGMENTS)]),
      ]),
      seg("CNT", "C", SEGMENTS),
    ],
  },
};

function registry(release: "96A" | "01B"): RegistryView {
  return {
    directory: { agency: "UN", version: "D", release },
    dataElements,
    composites,
    // D.01B is given a more generous FTX for the sample that repeats its text element.
    segments: segments(release === "01B" ? 5 : 1),
    codeLists,
    messages,
  };
}

/** The registries of the two directories of the corpus. */
export const corpusRegistries: readonly RegistryView[] = [registry("96A"), registry("01B")];
