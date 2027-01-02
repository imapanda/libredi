import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { messageTypeName, NAMED_MESSAGE_TYPES } from "./names.ts";

// Under jsdom, import.meta.url is not a file URL: vitest runs from the package directory.
const flows = join(process.cwd(), "../../examples/flows/");
/** The EDIFACT message types of the reference flows, from their mappings. */
const types = [
  ...new Set(
    readdirSync(flows, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".mapping.yaml"))
      .map((file) => readFileSync(join(flows, file), "utf8"))
      .flatMap((text) => /syntax: edifact\s+type: ([A-Z0-9]{6})\b/.exec(text)?.[1] ?? []),
  ),
].sort();

describe("the names of the message types", () => {
  it.each(["en", "fr"] as const)("%s names the type of every reference flow", (language) => {
    expect(types).toEqual(expect.arrayContaining(["ORDERS", "RECADV", "ORDCHG"]));
    expect(types.filter((type) => messageTypeName(type, language) === undefined)).toEqual([]);
  });

  it("names nothing else than those types and the acknowledgement", () => {
    expect([...NAMED_MESSAGE_TYPES].sort()).toEqual([...types, "CONTRL"].sort());
  });

  it("gives no name to a type it does not know, or to none", () => {
    expect(messageTypeName("APERAK", "en")).toBeUndefined();
    expect(messageTypeName("toString", "en")).toBeUndefined();
    expect(messageTypeName(null, "fr")).toBeUndefined();
  });
});
