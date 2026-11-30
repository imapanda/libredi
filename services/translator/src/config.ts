import { readdir, readFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { type Archive, FilesystemArchive, S3Archive } from "@libredi/archive";
import type { RegistryView } from "@libredi/edifact";
import { createMappingPool } from "@libredi/mapping/pool";
import { checkRegistry, type Registry, validateRegistry } from "@libredi/registry";
import type { TranslatorOptions } from "./server.ts";

/*
 * What the translator is given by its environment:
 *
 *   LIBREDI_ARCHIVE_DIR        the archive on a filesystem (a volume shared with the worker), or
 *   LIBREDI_ARCHIVE_S3_ENDPOINT, _BUCKET, _REGION, _PREFIX, with AWS_ACCESS_KEY_ID and
 *                              AWS_SECRET_ACCESS_KEY: the archive in an S3 bucket
 *   LIBREDI_REGISTRIES         a folder of registries (contracts/registry), as `libredi registry
 *                              build` writes them; generated on the operator's machine (ADR 7)
 *   LIBREDI_MAPPING_WORKERS    worker threads of the mapping sandbox; default one per core
 *
 * Without an archive the translator starts and answers /healthz, and refuses conversions (503).
 */

export class ConfigError extends Error {}

function archiveFrom(env: NodeJS.ProcessEnv): Archive | undefined {
  const dir = env["LIBREDI_ARCHIVE_DIR"];
  const endpoint = env["LIBREDI_ARCHIVE_S3_ENDPOINT"];
  if (dir && endpoint)
    throw new ConfigError("set LIBREDI_ARCHIVE_DIR or LIBREDI_ARCHIVE_S3_ENDPOINT, not both");
  if (dir) return new FilesystemArchive(dir);
  if (!endpoint) return undefined;
  const required = (name: string): string => {
    const value = env[name];
    if (!value) throw new ConfigError(`${name} is needed with LIBREDI_ARCHIVE_S3_ENDPOINT`);
    return value;
  };
  return new S3Archive({
    endpoint,
    bucket: required("LIBREDI_ARCHIVE_S3_BUCKET"),
    region: required("LIBREDI_ARCHIVE_S3_REGION"),
    accessKeyId: required("AWS_ACCESS_KEY_ID"),
    secretAccessKey: required("AWS_SECRET_ACCESS_KEY"),
    ...(env["LIBREDI_ARCHIVE_S3_PREFIX"] ? { prefix: env["LIBREDI_ARCHIVE_S3_PREFIX"] } : {}),
  });
}

/** The registries of a folder: its .json files, each checked against the schema and its rules. */
export async function loadRegistries(folder: string): Promise<RegistryView[]> {
  const registries: RegistryView[] = [];
  const names = (await readdir(folder))
    .filter((name) => name.endsWith(".json") && !name.startsWith("."))
    .sort();
  for (const name of names) {
    let document: unknown;
    try {
      document = JSON.parse(await readFile(join(folder, name), "utf8"));
    } catch (error) {
      throw new ConfigError(
        `registry ${name} cannot be read: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const problems = [...validateRegistry(document)];
    if (problems.length === 0) problems.push(...checkRegistry(document as Registry));
    if (problems.length > 0) {
      throw new ConfigError(
        `${name} is not a valid registry: ${problems[0]?.path || "/"} ${problems[0]?.message}`,
      );
    }
    registries.push(document as RegistryView);
  }
  return registries;
}

export async function optionsFrom(env: NodeJS.ProcessEnv): Promise<TranslatorOptions> {
  const archive = archiveFrom(env);
  const folder = env["LIBREDI_REGISTRIES"];
  const registries = folder ? await loadRegistries(folder) : [];
  const workers = Number(env["LIBREDI_MAPPING_WORKERS"] ?? availableParallelism());
  if (!Number.isSafeInteger(workers) || workers < 1) {
    throw new ConfigError("LIBREDI_MAPPING_WORKERS must be a whole number of 1 or more");
  }
  return {
    registries,
    ...(archive === undefined
      ? {}
      : {
          archive,
          pool: createMappingPool({
            size: workers,
            // Bundled (dist/main.js), the worker of the mapping sandbox is dist/worker.js.
            ...(import.meta.url.endsWith(".js")
              ? { workerUrl: new URL("./worker.js", import.meta.url) }
              : {}),
          }),
        }),
  };
}
