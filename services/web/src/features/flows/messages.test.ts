import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FLOW_NEEDS } from "./flow.ts";
import { flowsEn } from "./messages.ts";

// The languages are checked with those of every feature (src/i18n/catalogs.test.ts); here, that the
// texts are those the form and the list use.
const folder = join(process.cwd(), "src/features/flows/");
const sources = readdirSync(folder)
  .filter((file) => file.endsWith(".tsx") && !file.endsWith(".test.tsx"))
  .map((file) => readFileSync(`${folder}${file}`, "utf8"))
  .concat(readFileSync(join(process.cwd(), "src/routes/FlowsPage.tsx"), "utf8"));

describe("the texts of the form of a flow", () => {
  it("has a text for everything a flow may need, and uses every text", () => {
    const built = [
      ...FLOW_NEEDS.map((need) => `flowForm.need.${need}`),
      "flowForm.problem.formatYaml",
      "flowForm.problem.formatKind",
    ];
    const named = sources.flatMap((text) =>
      [...text.matchAll(/"(flowForm\.[\w.]+)"/g)].map((match) => match[1] ?? ""),
    );
    expect([...new Set([...built, ...named])].sort()).toEqual(Object.keys(flowsEn).sort());
  });
});
