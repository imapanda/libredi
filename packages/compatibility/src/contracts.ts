import { parse } from "yaml";
import type { Tree } from "./baseline.ts";
import { type CompareOptions, compareSchemas } from "./json-schema.ts";
import { compareOpenApi } from "./openapi.ts";
import { SchemaSet } from "./schema.ts";

/*
 * The contracts of contracts/ that are schemas, and how each is compared: who writes the documents
 * it describes decides what breaks (json-schema.ts).
 */

interface SchemaContract {
  /** The schema files, from the root of the repository. */
  readonly files: RegExp;
  readonly options: Pick<CompareOptions, "side" | "closedEnums">;
}

const SCHEMAS: readonly SchemaContract[] = [
  {
    // Written by the mappings of the users, read by their other mappings, which list the values.
    files: /^contracts\/canonical\/v\d+\/[a-z-]+\.schema\.json$/,
    options: { side: "accepts", closedEnums: true },
  },
  {
    // Written by the users, and kept in their own repositories.
    files:
      /^contracts\/(flow|mapping|overrides|retention|erp-formats\/v\d+)\/[a-z-]+\.schema\.json$/,
    options: { side: "accepts" },
  },
  {
    // Built by the version before, on the disk of the installation.
    files: /^contracts\/registry\/[a-z-]+\.schema\.json$/,
    options: { side: "accepts" },
  },
  {
    // Left in the queues by the version before, or sent by it during a rolling upgrade.
    files: /^contracts\/jobs\/[a-z-]+\.schema\.json$/,
    options: { side: "accepts" },
  },
  {
    // Sent to the webhooks of the users.
    files: /^contracts\/alerts\/[a-z-]+\.schema\.json$/,
    options: { side: "gives" },
  },
];

const isSchema = (path: string) => /^contracts\/.*\.schema\.json$/.test(path);
const isOpenApi = (path: string) => /^contracts\/openapi\/[a-z-]+\.yaml$/.test(path);

/** What breaks in the contracts of contracts/ from one version to the other, one line each. */
export function compareContracts(before: Tree, after: Tree): string[] {
  const found: string[] = [];
  // A list that matches no file would say that all is well.
  const lists = [/^contracts\/openapi\/api\.yaml$/, ...SCHEMAS.map(({ files }) => files)];
  for (const files of lists) {
    if (!before.paths.some((path) => files.test(path))) {
      throw new Error(`${before.name} has no file ${files.source}`);
    }
  }
  for (const path of before.paths.filter(isOpenApi)) {
    if (!after.has(path)) found.push(`${path}: is removed`);
    else found.push(...compareOpenApi(parse(before.text(path)), parse(after.text(path)), path));
  }

  const schemas = (tree: Tree) =>
    new SchemaSet(
      new Map(
        tree.paths.filter(isSchema).map((path) => [path, JSON.parse(tree.text(path)) as unknown]),
      ),
    );
  const [setBefore, setAfter] = [schemas(before), schemas(after)];
  for (const path of before.paths.filter(isSchema)) {
    const contract = SCHEMAS.find(({ files }) => files.test(path));
    if (contract === undefined) {
      throw new Error(`${path}: say who writes its documents, in packages/compatibility`);
    }
    if (!after.has(path)) {
      found.push(`${path}: is removed`);
      continue;
    }
    found.push(
      ...compareSchemas(
        { set: setBefore, schema: setBefore.root(path) },
        { set: setAfter, schema: setAfter.root(path) },
        `${path}:`,
        contract.options,
      ),
    );
  }
  return [...new Set(found)];
}
