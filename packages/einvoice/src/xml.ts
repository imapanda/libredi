/** A small writer of XML elements: text is escaped, empty optional elements are left out. */
export type Node = string | undefined | false | null | readonly Node[];

/** Escapes text and attribute values; refuses characters XML 1.0 cannot carry. */
export function escapeXml(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: these are what XML 1.0 forbids
  const cleaned = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, " ");
  return cleaned
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** An element with attributes and children; nothing when it has neither text nor children. */
export function el(
  name: string,
  attributes: Record<string, string | undefined>,
  ...children: Node[]
): string {
  const body = flatten(children).join("");
  if (body === "") return "";
  const attrs = Object.entries(attributes)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(([key, value]) => ` ${key}="${escapeXml(value)}"`)
    .join("");
  return `<${name}${attrs}>${body}</${name}>`;
}

/** An element holding text; nothing when the text is absent. */
export function text(
  name: string,
  value: string | undefined,
  attributes: Record<string, string | undefined> = {},
): string {
  if (value === undefined || value === "") return "";
  const attrs = Object.entries(attributes)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(([key, v]) => ` ${key}="${escapeXml(v)}"`)
    .join("");
  return `<${name}${attrs}>${escapeXml(value)}</${name}>`;
}

function flatten(nodes: readonly Node[]): string[] {
  return nodes.flatMap((node) => {
    if (node === undefined || node === null || node === false || node === "") return [];
    if (typeof node === "string") return [node];
    return flatten(node);
  });
}
