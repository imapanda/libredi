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
  "1000": element("document name", "an", 1, AN),
  "1001": element("document name code", "an", 1, AN),
  "1004": element("document identifier", "an", 1, AN),
  "1073": element("document line indicator", "an", 1, AN),
  "1082": element("line number", "n", 1, 6),
  "1153": element("reference qualifier", "an", 1, AN),
  "1154": element("reference number", "an", 1, AN),
  "1225": element("message function", "an", 1, AN),
  "1229": element("action", "an", 1, AN),
  "1496": element("goods item number", "n", 1, N),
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
  "3194": element("account number", "an", 1, AN),
  "3207": element("country", "an", 1, AN),
  "3225": element("place identifier", "an", 1, AN),
  "3227": element("place qualifier", "an", 1, AN),
  "3239": element("country of origin", "an", 1, AN),
  "3251": element("postal code", "an", 1, AN),
  "3412": element("contact name", "an", 1, AN),
  "3413": element("contact code", "an", 1, AN),
  "3453": element("language", "an", 1, AN),
  "4065": element("carriage condition", "an", 1, AN),
  "4219": element("transport priority", "an", 1, AN),
  "4221": element("discrepancy", "an", 1, AN),
  "4017": element("schedule status", "an", 1, AN),
  "4233": element("marking instruction", "an", 1, AN),
  "4237": element("payer of the charges", "an", 1, AN),
  "4279": element("payment terms type", "an", 1, AN),
  "4347": element("product identification function", "an", 1, AN),
  "4440": element("free text", "an", 1, 50),
  "4451": element("text subject", "an", 1, AN),
  "4461": element("payment means", "an", 1, AN),
  "4465": element("adjustment reason", "an", 1, AN),
  "4501": element("stock movement", "an", 1, AN),
  "5004": element("amount", "n", 1, N),
  "5025": element("amount qualifier", "an", 1, AN),
  "5118": element("price", "n", 1, N),
  "5125": element("price qualifier", "an", 1, AN),
  "5153": element("tax type", "an", 1, AN),
  "5237": element("charge category", "an", 1, AN),
  // Text in both directories: a partner may write its rate with a comma.
  "5278": element("tax rate", "an", 1, AN),
  "5283": element("duty function", "an", 1, AN),
  "5463": element("allowance or charge", "an", 1, AN),
  "5284": element("price basis", "n", 1, N),
  "5305": element("tax category", "an", 1, AN),
  "5375": element("price type", "an", 1, AN),
  "5379": element("product group type", "an", 1, AN),
  "5387": element("price type qualifier", "an", 1, AN),
  "6063": element("quantity qualifier", "an", 1, AN),
  "6064": element("quantity variance", "n", 1, N),
  "6066": element("control value", "n", 1, N),
  "6069": element("control qualifier", "an", 1, AN),
  "6152": element("range maximum", "n", 1, N),
  "6162": element("range minimum", "n", 1, N),
  "6167": element("range qualifier", "an", 1, AN),
  "6245": element("temperature qualifier", "an", 1, AN),
  "6311": element("measurement purpose", "an", 1, AN),
  "6313": element("measured dimension", "an", 1, AN),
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
  "7273": element("transport service", "an", 1, AN),
  "7402": element("identity number", "an", 1, AN),
  "7405": element("identity type", "an", 1, AN),
  "8051": element("transport stage", "an", 1, AN),
  "8053": element("equipment", "an", 1, AN),
  "8067": element("transport mode", "an", 1, AN),
  "8273": element("dangerous goods regulation", "an", 1, AN),
};

// The reader replaces a decimal comma in a number, and leaves a text as it is, so these types are
// those of each directory: a mapping tested here must read a partner's comma.
const decimals = (release: Release): Record<string, DataElementView> => {
  const decimal = (name: string) =>
    release === "96A" ? element(name, "n", 1, N) : element(name, "an", 1, AN);
  return { "6060": decimal("quantity"), "6314": decimal("measurement value") };
};

// Only the components the samples fill, up to the last one they fill.
const composites: RegistryView["composites"] = {
  C002: {
    name: "Test document name",
    components: [C("1001"), C("0000"), C("0000"), C("1000")],
  },
  C056: { name: "Test contact", components: [C("3413"), C("3412")] },
  C059: { name: "Test street", components: [M("3042"), C("3042"), C("3042"), C("3042")] },
  C076: { name: "Test communication contact", components: [M("3148"), M("3155")] },
  C078: { name: "Test account", components: [C("3194")] },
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
  C174: { name: "Test measured value", components: [M("6411"), C("6314")] },
  C186: { name: "Test quantity details", components: [M("6063"), M("6060"), C("6411")] },
  C202: { name: "Test package type", components: [C("7065")] },
  C220: { name: "Test transport mode", components: [C("8067")] },
  C229: { name: "Test charge category", components: [M("5237")] },
  C233: { name: "Test transport service", components: [M("7273")] },
  C208: { name: "Test identity numbers", components: [M("7402"), C("7402")] },
  C213: { name: "Test packages", components: [C("7224"), C("7065"), C("0000"), C("3055")] },
  C210: { name: "Test shipping marks", components: [C("0000"), C("0000")] },
  C214: { name: "Test service", components: [C("0000"), C("0000"), C("0000"), C("7160")] },
  C212: { name: "Test item number identification", components: [C("7140"), C("7143")] },
  C270: { name: "Test control", components: [M("6069"), C("6066"), C("6411")] },
  C273: {
    name: "Test item description",
    components: [C("0000"), C("0000"), C("0000"), C("7008"), C("7008")],
  },
  C279: { name: "Test quantity variance", components: [M("6064"), C("6063")] },
  C280: { name: "Test range", components: [M("6411"), C("6162"), C("6152")] },
  C502: { name: "Test measurement details", components: [C("6313")] },
  C503: { name: "Test document details", components: [C("1004")] },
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
  C536: { name: "Test carriage condition", components: [M("4065")] },
  C537: { name: "Test transport priority", components: [M("4219")] },
  C524: { name: "Test handling instructions", components: [C("0000")] },
  C534: { name: "Test payment details", components: [C("0000"), C("0000"), C("4461")] },
  C517: { name: "Test place", components: [C("3225"), C("0000"), C("3055"), C("0000")] },
};

type Release = "96A" | "01B";

// Only the elements the samples fill, up to the last one they fill.
const segments = (release: Release): RegistryView["segments"] => ({
  AJT: { name: "Test adjustment", elements: [M("4465")] },
  ALC: {
    name: "Test allowance or charge",
    elements: [M("5463"), C("0000"), C("0000"), C("0000"), C("C214")],
  },
  ALI: { name: "Test additional information", elements: [C("3239")] },
  APR: { name: "Test price multiplier", elements: [C("0000")] },
  BGM: {
    name: "Test beginning of message",
    // The document number: a simple element in D.96A, a composite from D.97A on.
    elements: [C("C002"), C(release === "96A" ? "1004" : "C106"), C("1225")],
  },
  CNT: { name: "Test control total", elements: [M("C270")] },
  // The communication number may repeat, as in D.01B: the syntax 4 sample repeats it.
  COM: { name: "Test communication", elements: [M("C076", SEGMENTS)] },
  CPI: { name: "Test charge payment", elements: [C("C229"), C("0000"), C("4237")] },
  CPS: { name: "Test hierarchy", elements: [M("7164"), C("7166")] },
  CTA: { name: "Test contact", elements: [C("3139"), C("C056")] },
  CUX: { name: "Test currencies", elements: [C("C504"), C("C504")] },
  DGS: { name: "Test dangerous goods", elements: [C("8273")] },
  DIM: { name: "Test dimensions", elements: [M("0000")] },
  DLI: { name: "Test document line", elements: [M("1073"), M("1082")] },
  DOC: { name: "Test document", elements: [M("C002"), C("C503")] },
  DTM: { name: "Test date", elements: [M("C507")] },
  EQD: { name: "Test equipment", elements: [M("8053")] },
  FII: { name: "Test bank account", elements: [M("3035"), C("C078")] },
  FTX: {
    name: "Test free text",
    elements: [M("4451"), C("0000"), C("0000"), C("C108"), C("3453")],
  },
  GID: { name: "Test goods item", elements: [C("1496"), C("C213"), C("C213")] },
  GIN: {
    name: "Test identity",
    elements: [M("7405"), M("C208"), C("C208"), C("C208"), C("C208"), C("C208")],
  },
  HAN: { name: "Test handling", elements: [C("C524")] },
  IMD: { name: "Test item description", elements: [C("7077"), C("0000"), C("C273")] },
  SCC: { name: "Test schedule", elements: [M("4017")] },
  LIN: { name: "Test line", elements: [C("1082"), C("1229"), C("C212")] },
  LOC: { name: "Test place", elements: [M("3227"), C("C517")] },
  MEA: { name: "Test measurement", elements: [M("6311"), C("C502"), C("C174")] },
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
  PAI: { name: "Test payment instructions", elements: [M("C534")] },
  PAC: { name: "Test package", elements: [C("7224"), C("0000"), C("C202")] },
  PAT: { name: "Test payment terms", elements: [M("4279")] },
  PCI: { name: "Test marking", elements: [C("4233"), C("C210")] },
  PGI: { name: "Test product group", elements: [M("5379")] },
  PIA: { name: "Test additional product id", elements: [M("4347"), M("C212"), C("C212")] },
  PRI: { name: "Test price", elements: [C("C509")] },
  QTY: { name: "Test quantity", elements: [M("C186")] },
  INV: { name: "Test stock details", elements: [C("4501")] },
  QVR: { name: "Test quantity variances", elements: [C("C279"), C("4221")] },
  RFF: { name: "Test reference", elements: [M("C506")] },
  RNG: { name: "Test range details", elements: [M("6167"), C("C280")] },
  TAX: {
    name: "Test duty or tax",
    elements: [M("5283"), C("C241"), C("0000"), C("0000"), C("C243"), C("5305")],
  },
  TDT: { name: "Test transport", elements: [M("8051"), C("0000"), C("C220")] },
  TMP: { name: "Test temperature", elements: [M("6245")] },
  TSR: { name: "Test transport service", elements: [C("C536"), C("C233"), C("C537")] },
  UNS: { name: "Test section control", elements: [M("0081")] },
});

const codeLists: RegistryView["codeLists"] = {
  "3035": {
    closed: true,
    codes: {
      BY: { name: "Test buyer" },
      CA: { name: "Test carrier" },
      CN: { name: "Test consignee" },
      CZ: { name: "Test consignor" },
      DP: { name: "Test delivery party" },
      FP: { name: "Test freight payer" },
      GY: { name: "Test inventory reporting party" },
      MR: { name: "Test message recipient" },
      MS: { name: "Test message sender" },
      PE: { name: "Test payee" },
      PR: { name: "Test payer" },
      SN: { name: "Test store" },
      CO: { name: "Test head office" },
      WH: { name: "Test warehouse" },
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
    PRICAT: {
      nodes: [
        ...header,
        seg("FTX", "C", SEGMENTS),
        group("SG1", "RFF", GROUPS, [seg("DTM", "C", SEGMENTS)]),
        ...parties("SG2", "SG3"),
        group("SG6", "CUX", GROUPS, [seg("DTM", "C", SEGMENTS)]),
        group("SG10", "ALC", GROUPS),
        group(d96a ? "SG16" : "SG17", "PGI", GROUPS, [
          seg("DTM", "C", SEGMENTS),
          group(d96a ? "SG18" : "SG19", "PRI", GROUPS),
          group(d96a ? "SG33" : "SG36", "LIN", GROUPS, [
            seg("PIA", "C", SEGMENTS),
            seg("IMD", "C", SEGMENTS),
            seg("MEA", "C", SEGMENTS),
            seg("QTY", "C", SEGMENTS),
            seg("ALI", "C", SEGMENTS),
            seg("DTM", "C", SEGMENTS),
            seg("FTX", "C", SEGMENTS),
            group(d96a ? "SG35" : "SG38", "TAX", GROUPS),
            group(d96a ? "SG36" : "SG39", "CUX", GROUPS),
            group(d96a ? "SG37" : "SG40", "PRI", GROUPS, [
              seg("CUX", "C"),
              seg("APR", "C"),
              seg("RNG", "C"),
              seg("DTM", "C", SEGMENTS),
            ]),
            group(d96a ? "SG38" : "SG41", "ALC", GROUPS),
          ]),
        ]),
      ],
    },
    INVRPT: {
      nodes: [
        ...header,
        group("SG1", "RFF", GROUPS, [seg("DTM", "C", SEGMENTS)]),
        ...parties("SG2", "SG3"),
        group("SG6", "CPS", GROUPS),
        group("SG9", "LIN", GROUPS, [
          seg("PIA", "C", SEGMENTS),
          seg("IMD", "C", SEGMENTS),
          seg("LOC", "C", SEGMENTS),
          seg("DTM", "C", SEGMENTS),
          // A quantity opens its group in D.96A, and follows an INV that does in D.01B.
          group("SG11", d96a ? "QTY" : "INV", GROUPS, [
            d96a ? seg("INV", "C") : seg("QTY", "M"),
            seg("GIN", "C", SEGMENTS),
            seg("LOC", "C", SEGMENTS),
            seg("DTM", "C", SEGMENTS),
          ]),
        ]),
      ],
    },
    SLSRPT: {
      nodes: [
        ...header,
        ...(d96a
          ? [group("SG1", "NAD", GROUPS), group("SG3", "RFF", GROUPS)]
          : [group("SG1", "RFF", GROUPS), group("SG2", "NAD", GROUPS)]),
        group(d96a ? "SG4" : "SG5", "CUX", GROUPS, [seg("DTM", "C", SEGMENTS)]),
        group(d96a ? "SG5" : "SG6", "LOC", GROUPS, [
          seg("DTM", "C", SEGMENTS),
          group(d96a ? "SG7" : "SG8", "LIN", GROUPS, [
            seg("PIA", "C", SEGMENTS),
            seg("IMD", "C", SEGMENTS),
            seg("MOA", "C", SEGMENTS),
            ...(d96a ? [seg("PRI", "C", SEGMENTS)] : [group("SG9", "PRI", GROUPS)]),
            group(d96a ? "SG8" : "SG10", "QTY", GROUPS),
          ]),
        ]),
        ...(d96a ? [] : [seg("UNS", "M")]),
      ],
    },
    REMADV: {
      nodes: [
        ...header,
        seg("RFF", "C", SEGMENTS),
        seg("FII", "C", SEGMENTS),
        seg("PAI", "C"),
        seg("FTX", "C", SEGMENTS),
        group("SG1", "NAD", GROUPS),
        group(d96a ? "SG3" : "SG4", "CUX", GROUPS, [seg("DTM", "C")]),
        group(d96a ? "SG4" : "SG5", "DOC", GROUPS, [
          seg("MOA", "M", SEGMENTS),
          seg("DTM", "C", SEGMENTS),
          group(d96a ? "SG5" : "SG6", "CUX", GROUPS),
          group(d96a ? "SG6" : "SG7", "AJT", GROUPS, [seg("MOA", "C"), seg("FTX", "C", SEGMENTS)]),
          group(d96a ? "SG8" : "SG10", "DLI", GROUPS, [seg("MOA", "C", SEGMENTS)]),
        ]),
        seg("UNS", "M"),
        seg("MOA", "M", SEGMENTS),
      ],
    },
    PARTIN: {
      nodes: [
        ...header,
        seg("FTX", "C", SEGMENTS),
        group("SG1", "RFF", GROUPS, [seg("DTM", "C")]),
        group("SG2", "NAD", GROUPS, [group("SG3", "CTA", GROUPS, [seg("COM", "C", SEGMENTS)])]),
        seg("UNS", "M"),
        group("SG4", "NAD", GROUPS, [
          seg("DTM", "C", SEGMENTS),
          group("SG6", "RFF", GROUPS, [seg("DTM", "C")]),
          group("SG7", "CTA", GROUPS, [seg("COM", "C", SEGMENTS)]),
        ]),
      ],
    },
    // The same groups in both directories.
    IFTMIN: {
      nodes: [
        ...header,
        seg("TSR", "C", SEGMENTS),
        seg("MOA", "C", SEGMENTS),
        seg("FTX", "C", SEGMENTS),
        seg("CNT", "C", SEGMENTS),
        group("SG1", "LOC", GROUPS),
        group("SG3", "RFF", GROUPS, [seg("DTM", "C", SEGMENTS)]),
        group("SG6", "CPI", GROUPS, [seg("MOA", "C", SEGMENTS)]),
        group("SG8", "TDT", GROUPS),
        group("SG11", "NAD", GROUPS, [
          seg("LOC", "C", SEGMENTS),
          group("SG12", "CTA", GROUPS, [seg("COM", "C", SEGMENTS)]),
        ]),
        group("SG18", "GID", GROUPS, [
          seg("HAN", "C"),
          seg("TMP", "C"),
          seg("RNG", "C"),
          seg("FTX", "C", SEGMENTS),
          group("SG20", "MEA", GROUPS),
          group("SG21", "DIM", GROUPS),
          group("SG23", "PCI", GROUPS, [seg("GIN", "C", SEGMENTS)]),
          group("SG32", "DGS", GROUPS),
        ]),
        group("SG37", "EQD", GROUPS),
      ],
    },
  };
};

function registry(release: Release): RegistryView {
  return {
    directory: { agency: "UN", version: "D", release },
    dataElements: { ...dataElements, ...decimals(release) },
    composites,
    segments: segments(release),
    codeLists,
    messages: messages(release),
  };
}

/** The registries of the two directories of the corpus. */
export const corpusRegistries: readonly RegistryView[] = [registry("96A"), registry("01B")];
