import { readdirSync, readFileSync } from "node:fs";
import common from "../../../contracts/canonical/v1/common.schema.json" with { type: "json" };
import formats from "../../../contracts/erp-formats/v1/common.schema.json" with { type: "json" };
import format from "../../../contracts/erp-formats/v1/einvoice.schema.json" with { type: "json" };

/*
 * What an assistant must know to draft a mapping, and cannot read anywhere through the api: how a
 * mapping is written (docs/mapping-reference.md) and the documents it gives (contracts/canonical).
 * And the format of an electronic invoice (contracts/erp-formats), which create_flow only names.
 *
 * Read once, when the service starts, from the pages of the repository, so that they are never those
 * of yesterday: three folders up from this one, or from the bundle of the image (/app/dist), whose
 * root has /docs and /contracts for it. A page that is not there stops the service at its start.
 */

const at = (path: string) => new URL(`../../../${path}`, import.meta.url);
const text = (path: string) => readFileSync(at(path), "utf8");

const CANONICAL = "contracts/canonical/v1/";
const SCHEMA = ".schema.json";

/** A canonical schema with the definitions it uses, without what only a validator needs. */
function canonical(file: string): string {
  const read = (name: string) => {
    const { $schema: _, $id: __, ...schema } = JSON.parse(text(`${CANONICAL}${name}${SCHEMA}`));
    return schema as unknown;
  };
  return JSON.stringify({ [file]: read(file), common: read("common") });
}

/** The format of an electronic invoice, with the definitions it uses, by the names it refers to them. */
const einvoice = JSON.stringify({
  "einvoice.schema.json": { ...format, $schema: undefined, $id: undefined },
  "common.schema.json": { $defs: { name: formats.$defs.name } },
  [common.$id]: { $defs: common.$defs },
});

/** The canonical documents by the names mappings give them: `order-response` is `orderResponse`. */
const documents = readdirSync(at(CANONICAL))
  .filter((file) => file.endsWith(SCHEMA) && file !== `common${SCHEMA}`)
  .map((file) => file.replace(SCHEMA, ""))
  .sort();

const REFERENCE: Readonly<Record<string, string>> = {
  // Without the front links, whose targets an assistant cannot open.
  mapping: text("docs/mapping-reference.md").replace(/\[([^\]]+)\]\((?!https?:)[^)]*\)/g, "$1"),
  ...Object.fromEntries(
    documents.map((file) => [
      file.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase()),
      canonical(file),
    ]),
  ),
  einvoice,
};

export const TOPICS = Object.keys(REFERENCE) as [string, ...string[]];

/** The text of a topic: Libredi's own, from the repository, never a partner's. */
export const referenceText = (topic: string): string => REFERENCE[topic] ?? "";
