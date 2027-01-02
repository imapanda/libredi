import { basename, dirname } from "node:path";

/*
 * The configuration files of the connectors that a release shipped. The connectors are written in
 * Go: their own test loads copies of these files (services/connectors/internal/service,
 * release_test.go), which a test here keeps identical to the ones of the release.
 */
export const CONNECTORS_FILES = [
  "services/connectors/connectors.example.json",
  "services/connectors/connectors.compose.json",
  "e2e/connectors.json",
] as const;

/** Where the copy of a file is: under `testdata/release/`, in the folder it came from. */
export const connectorsCopy = (path: string): URL =>
  new URL(
    `../../../services/connectors/internal/service/testdata/release/${basename(dirname(path))}/${basename(path)}`,
    import.meta.url,
  );
