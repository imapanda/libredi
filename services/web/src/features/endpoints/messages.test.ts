import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { endpointsEn } from "./messages.ts";
import { KNOWN_SETTINGS, ROW_TYPES, SECRET_SOURCES } from "./settings.ts";

// The languages are checked with those of every feature (src/i18n/catalogs.test.ts); here, that the
// texts are those the form uses.
const folder = join(process.cwd(), "src/features/endpoints/");
const sources = readdirSync(folder)
  .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$|messages(\.fr)?\.ts$/.test(file))
  .map((file) => readFileSync(`${folder}${file}`, "utf8"))
  // The page that opens it.
  .concat(readFileSync(join(process.cwd(), "src/routes/EndpointsPage.tsx"), "utf8"));

describe("the texts of the form of an endpoint", () => {
  it("has a text for every setting, type and place the form knows, and uses every text", () => {
    const settings = Object.values(KNOWN_SETTINGS).flat();
    const built = [
      ...settings.map(({ name }) => `endpointForm.known.${name}`),
      ...settings.flatMap((setting) =>
        setting.type === "choice"
          ? setting.choices.map((choice) => `endpointForm.choice.${choice}`)
          : [],
      ),
      ...ROW_TYPES.map((type) => `endpointForm.type.${type}`),
      ...SECRET_SOURCES.flatMap((source) => [
        `endpointForm.secret.source.${source}`,
        `endpointForm.secret.name.${source}`,
        `endpointForm.secret.format.${source}`,
      ]),
      ...["secret", "address", "secretName", "number", "json", "twice", "noName"].map(
        (reason) => `endpointForm.problem.${reason}`,
      ),
    ];
    const named = sources.flatMap((text) =>
      [...text.matchAll(/"(endpointForm\.[\w.]+)"/g)].map((match) => match[1] ?? ""),
    );
    expect([...new Set([...built, ...named])].sort()).toEqual(Object.keys(endpointsEn).sort());
  });
});
