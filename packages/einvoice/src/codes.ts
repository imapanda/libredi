/*
 * The codes of an electronic invoice that come from a partner or a format: its countries, its
 * currency and its units. The official rules refuse one that is not in their lists, so it is refused
 * here first. The lists are not copied: Node.js knows the countries and the currencies, and the
 * units below are the common ones, written by hand. scripts/check-codes.ts holds them to the lists of
 * the official artefacts: what is accepted here is in them.
 */

/** What Node.js knows as regions and ISO 3166-1 does not have as countries. */
const NOT_COUNTRIES = new Set("AC CP CQ DG EA EU EZ IC QO TA UN XA XB XK ZZ".split(" "));
const regions = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });
const countries = new Map<string, boolean>();

/** Whether two letters are a country, or Northern Ireland (XI), which has VAT numbers of its own. */
export function isCountry(code: string): boolean {
  let known = countries.get(code);
  if (known === undefined) {
    known =
      code === "XI" ||
      (/^[A-Z]{2}$/.test(code) &&
        !NOT_COUNTRIES.has(code) &&
        regions.of(code) !== undefined &&
        // A former or another name of a country, such as UK, has a code that it stands for.
        new Intl.Locale(`und-${code}`).region === code);
    // At most 676 codes of two letters, whatever partners send; anything else is not kept.
    if (/^[A-Z]{2}$/.test(code)) countries.set(code, known);
  }
  return known;
}

/** Currencies that Node.js still lists and that were withdrawn. */
const WITHDRAWN = new Set("ANG BGN CUC HRK SLL ZWL".split(" "));
const currencies = new Set(
  Intl.supportedValuesOf("currency").filter((code) => !WITHDRAWN.has(code)),
);

export const isCurrency = (code: string): boolean => currencies.has(code);

/** Units written as they are: UN/ECE Recommendation 20. */
const UNITS = new Set(
  // Pieces and counts; weights; volumes; lengths; surfaces; times; energy; services.
  (
    "C62 H87 EA NAR SET PR DZN CEN MIL KT P1 " +
    "MGM GRM KGM DTN TNE LBR ONZ " +
    "MLT CLT DLT LTR HLT CMQ DMQ MTQ GLL " +
    "MMT CMT DMT MTR KMT INH FOT YRD " +
    "MMK CMK DMK MTK " +
    "SEC MIN HUR DAY WEE MON ANN " +
    "WHR KWH MWH KWT " +
    "ACT E48 LS"
  ).split(" "),
);

/** Codes of EDIFACT partners that Recommendation 20 has under another one: pieces. */
const PIECES = new Set(["PCE", "PCS"]);

/**
 * Packages, by their code of UN/ECE Recommendation 21, which an electronic invoice writes after an X:
 * bags, bottles, boxes, cans, cartons, cases, crates, drums, packets, pallets, rolls, tubes and the
 * like. The code itself is kept, so it says what the partner meant by it.
 */
const PACKAGES = new Set(
  "BA BE BG BI BJ BO BX CA CH CR CS CT CU CY DR JR PA PC PF PK PL PU PX RO SA TB TN TU".split(" "),
);

/** The code an electronic invoice writes for a unit, or undefined when it is not known here. */
export function unitCode(code: string): string | undefined {
  if (PIECES.has(code)) return "H87";
  if (UNITS.has(code)) return code;
  if (PACKAGES.has(code)) return `X${code}`;
  return code.startsWith("X") && PACKAGES.has(code.slice(1)) ? code : undefined;
}

/** Every unit known here, for the scripts that hold them to the official lists. */
export const KNOWN_UNITS: readonly string[] = [...PIECES, ...UNITS, ...PACKAGES];
