import { CODE_PAGES } from "./code-pages.ts";
import type { TextEncoding } from "./encoding.ts";

/**
 * The names a file may give to each encoding, in lowercase. US-ASCII is a part of all. Many programs
 * on Windows say ISO-8859-1 and write Windows-1252, which is the same but for 27 characters that
 * ISO-8859-1 does not have, the euro sign among them: browsers read the name so too.
 */
const ENCODING_NAMES: Readonly<Partial<Record<TextEncoding, readonly string[]>>> = {
  "utf-8": ["utf8"],
  "utf-16le": ["utf-16"],
  "windows-1250": ["cp1250"],
  "windows-1251": ["cp1251"],
  "windows-1252": ["cp1252", "iso-8859-1", "latin1"],
  "windows-1253": ["cp1253"],
  "windows-1254": ["cp1254", "iso-8859-9", "latin5"],
  "windows-1257": ["cp1257"],
  "iso-8859-1": ["latin1"],
  "iso-8859-2": ["latin2"],
  "iso-8859-9": ["latin5"],
  "iso-8859-15": ["latin-9"],
  cp437: ["ibm437"],
  cp850: ["ibm850"],
  cp852: ["ibm852"],
  cp858: ["ibm858", "ibm00858"],
};

/** Whether a file that says `name`, in lowercase, may be in an encoding. */
export const isNamed = (encoding: TextEncoding, name: string): boolean =>
  name === encoding || (ENCODING_NAMES[encoding] ?? []).includes(name);

/** The encoding that a name is the one of, the one of ISO before the one that is said to be it. */
export function encodingNamed(name: string): TextEncoding | undefined {
  const all = ["utf-8", "utf-16le", ...Object.keys(CODE_PAGES)] as TextEncoding[];
  const named = all.filter((encoding) => isNamed(encoding, name));
  return named.find((encoding) => encoding === name || encoding.startsWith("iso")) ?? named[0];
}
