import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Encoding, ValidationIssue } from "../index.ts";

/** The sample corpus: fictitious interchanges and the results they must give (samples/x12). */
const corpus = fileURLToPath(new URL("../../../../samples/x12/", import.meta.url));

export interface ExpectedValid {
  readonly encoding: Encoding;
  readonly interchanges: readonly {
    /** As text, one character each. */
    readonly delimiters: {
      readonly element: string;
      readonly component: string;
      readonly repetition: string | null;
      readonly terminator: string;
    };
    /** The tag, then the elements as lists of repetitions, each a list of components. */
    readonly segments: readonly (readonly [string, ...(readonly (readonly string[])[])[]])[];
  }[];
}

export interface ExpectedInvalid {
  readonly complete: boolean;
  readonly expectedErrors: readonly (Pick<
    ValidationIssue,
    "code" | "severity" | "layer" | "expected" | "found"
  > & { readonly position: Omit<ValidationIssue["position"], "repetition"> })[];
}

export function samples(directory: "valid" | "invalid"): string[] {
  return readdirSync(`${corpus}${directory}`)
    .filter((name) => name.endsWith(".x12"))
    .map((name) => name.slice(0, -".x12".length))
    .sort();
}

export function readSample(directory: "valid" | "invalid", name: string): Uint8Array {
  return new Uint8Array(readFileSync(`${corpus}${directory}/${name}.x12`));
}

export function expectedOf<T>(directory: "valid" | "invalid", name: string): T {
  return JSON.parse(readFileSync(`${corpus}${directory}/${name}.expected.json`, "utf8")) as T;
}
