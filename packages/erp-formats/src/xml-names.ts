// Names as XML has them, for the reader and the writer.

// NameStartChar and NameChar of XML 1.0 (fifth edition) without the colon, which only separates a
// prefix. Letters with accents are allowed in names.
const START =
  "A-Z_a-z\\u{C0}-\\u{D6}\\u{D8}-\\u{F6}\\u{F8}-\\u{2FF}\\u{370}-\\u{37D}\\u{37F}-\\u{1FFF}\\u{200C}\\u{200D}\\u{2070}-\\u{218F}\\u{2C00}-\\u{2FEF}\\u{3001}-\\u{D7FF}\\u{F900}-\\u{FDCF}\\u{FDF0}-\\u{FFFD}\\u{10000}-\\u{EFFFF}";
const PART = `[${START}][${START}.0-9\\-\\u{B7}\\u{300}-\\u{36F}\\u{203F}\\u{2040}]*`;
const QUALIFIED = new RegExp(`^(?:${PART}:)?${PART}$`, "u");

/** Whether a text is the name of an element or an attribute, with a prefix or without one. */
export const isName = (text: string): boolean => QUALIFIED.test(text);

/** What tells an element or an attribute from another: its namespace and its local name. */
export const keyOf = (uri: string, local: string): string =>
  uri === "" ? local : `{${uri}}${local}`;
