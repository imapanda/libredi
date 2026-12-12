import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { parseInterchanges } from "./parser.ts";
import {
  checkParties,
  type PartyExpectation,
  partiesOf,
  partiesProblem,
  partyError,
} from "./parties.ts";
import type { Message } from "./tree.ts";

/*
 * The parties of a message against the flow's expected parties, on the fictitious order of the
 * reference flow orders-to-csv: buyer 9520000000011, supplier 9520000000035, delivery party
 * 9520000000028, all GS1 (agency 9).
 */

const repo = new URL("../../../", import.meta.url);
const order = async (edit: (text: string) => string = (text) => text): Promise<Message[]> => {
  const text = edit(
    await readFile(new URL("examples/flows/orders-to-csv/fixtures/po-0100.edi", repo), "utf8"),
  );
  return parseInterchanges(new TextEncoder().encode(text)).interchanges.flatMap((interchange) =>
    interchange.items.filter((item): item is Message => item.kind === "message"),
  );
};

const buyer: PartyExpectation = { function: "BY", identifiers: ["9520000000011"], agency: "9" };
const supplier: PartyExpectation = {
  function: "SU",
  identifiers: ["9520000000035", "9520000000042"],
};

describe("the parties of a message", () => {
  it("passes a message that names the expected parties, by one of their identifiers", async () => {
    expect(checkParties(await order(), [buyer, supplier])).toEqual([]);
  });

  it("refuses another buyer, by position and never by value", async () => {
    const messages = await order((text) =>
      text.replace("NAD+BY+9520000000011", "NAD+BY+9520000000097"),
    );
    const problems = checkParties(messages, [buyer, supplier]);
    expect(problems).toHaveLength(1);
    const [problem] = problems;
    expect(problem).toMatchObject({
      code: "UNEXPECTED_PARTY",
      message:
        "Message 1 of the file names a buyer (NAD with party function BY, segment 6 of the message) that is not one of the flow's expected parties.",
      issue: {
        code: "UNEXPECTED_PARTY",
        severity: "error",
        tag: "NAD",
        element: 2,
        component: 1,
        expected: null,
        found: null,
      },
    });
    // The offset is that of the NAD segment of the buyer.
    const text = new TextDecoder().decode(messages[0]?.interchange.source ?? new Uint8Array());
    expect(text.slice(problem?.issue.offset ?? 0)).toMatch(/^NAD\+BY\+/);
    expect(JSON.stringify(problems)).not.toContain("9520000000097");
  });

  it("refuses an identifier of another agency, when the flow names one", async () => {
    const messages = await order((text) =>
      text.replace("NAD+BY+9520000000011::9", "NAD+BY+9520000000011::ZZZ"),
    );
    expect(checkParties(messages, [buyer]).map((p) => p.code)).toEqual(["UNEXPECTED_PARTY"]);
    expect(checkParties(messages, [{ function: "BY", identifiers: ["9520000000011"] }])).toEqual(
      [],
    );
  });

  it("refuses a message without a required party, and passes it when the party is optional", async () => {
    const invoicee: PartyExpectation = { function: "IV", identifiers: ["9520000000011"] };
    expect(checkParties(await order(), [invoicee])).toMatchObject([
      {
        code: "MISSING_PARTY",
        message:
          "Message 1 of the file names no invoicee (NAD with party function IV), which the flow expects.",
        issue: { tag: "NAD", element: 1, component: null },
      },
    ]);
    expect(checkParties(await order(), [{ ...invoicee, required: false }])).toEqual([]);
  });

  it("sums the problems of a message up as the error of a failed message", async () => {
    const messages = await order((text) =>
      text.replace("NAD+BY+9520000000011", "NAD+BY+1").replace("NAD+SU+9520000000035", "NAD+SU+2"),
    );
    const error = partyError(checkParties(messages, [buyer, supplier], "the file built"));
    expect(error).toMatchObject({
      code: "UNEXPECTED_PARTY",
      issueCount: 2,
      message: expect.stringMatching(
        /^Message 1 of the file built names a buyer .* \(and 1 more\)$/,
      ),
    });
    expect(error.issues).toHaveLength(2);
  });
});

describe("the expected parties of a flow's settings", () => {
  it("are off unless the settings list some for the environment", () => {
    expect(partiesOf({}, "test")).toEqual({});
    expect(partiesOf({ parties: { production: [buyer] } }, "test")).toEqual({});
    expect(partiesOf({ parties: { test: [buyer] } }, "test")).toEqual({ parties: [buyer] });
  });

  it("say what is wrong with a list that cannot be used", () => {
    expect(partiesOf({ parties: [buyer] }, "test").problem).toBe(
      "settings.parties is an object, by environment",
    );
    const cases: [unknown, string][] = [
      [[], "is a list of 1 to 20 expected parties"],
      [[{ function: "buyer", identifiers: ["1"] }], "[0].function is a party function code"],
      [[{ function: "BY", identifiers: [] }], "[0].identifiers is a list of 1 to 100 identifiers"],
      [[{ function: "BY", identifiers: ["1"], agency: 9 }], "[0].agency is a code list agency"],
      [[{ function: "BY", identifiers: ["1"], required: "yes" }], "[0].required is true or false"],
      [[{ function: "BY", identifiers: ["1"], name: "Retail" }], "[0] has no name"],
    ];
    for (const [value, problem] of cases) {
      expect(partiesProblem(value, "settings.parties.test")).toContain(problem);
    }
    expect(partiesProblem([buyer, supplier], "settings.parties.test")).toBeUndefined();
  });
});
