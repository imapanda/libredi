import { describe, expect, it } from "vitest";
import { contextValues, pathTree, suggest, written } from "./completion.ts";

// A fictitious ORDERS message, as the translator gives it to a mapping.
const orders = {
  BGM: { e1: { c1: "220" }, e2: { c1: "PO-0100" } },
  DTM: [{ e1: { c1: "137", c2: "20301015", c3: "102" } }, { e1: { c1: "2", c2: "20301020" } }],
  SG2: [{ NAD: { e1: "BY", e2: { c1: "9520000000011" } } }],
  SG25: [
    { LIN: { e1: "1", e3: { c1: "9520000000103" } }, QTY: [{ e1: { c1: "21", c2: "4" } }] },
    { LIN: { e1: "2", e10: "x" }, QTY: [{ e1: { c1: "21", c2: "1" } }] },
  ],
  "unit price": 3,
};
const root = pathTree([orders]);

const at = (text: string, explicit = false) => suggest(text, text.length, root, root, explicit);

describe("the completion of input paths", () => {
  it("offers the segments and groups at the top, when asked or when a name is started", () => {
    expect(at("")).toBeUndefined();
    expect(at("", true)?.options).toEqual(["BGM", "DTM", "SG2", "SG25", "unit price"]);
    expect(at("SG")).toEqual({ from: 0, to: 2, options: ["SG2", "SG25"] });
  });

  it("offers the elements, then the components, of every occurrence", () => {
    expect(at("DTM.")?.options).toEqual(["e1"]);
    expect(at("DTM.e1.")?.options).toEqual(["c1", "c2", "c3"]);
    expect(at("SG25.LIN.")?.options).toEqual(["e1", "e3", "e10"]);
    expect(at("SG25.LIN.e1")?.options).toEqual(["e10"]);
  });

  it("reads through predicates and positions, and inside a predicate", () => {
    expect(at('DTM[e1.c1 = "137"].e1.')?.options).toEqual(["c1", "c2", "c3"]);
    expect(at("SG25[0].QTY[0].e1.c")?.options).toEqual(["c1", "c2"]);
    expect(at("DTM[e1.")?.options).toEqual(["c1", "c2", "c3"]);
    expect(at("SG2[NAD.e")?.options).toEqual(["e1", "e2"]);
  });

  it("reads $root from the input, and leaves other variables alone", () => {
    const line = pathTree([orders.SG25[0]]);
    expect(suggest("$root.B", 7, line, root)?.options).toEqual(["BGM"]);
    expect(suggest("LIN.", 4, line, root)?.options).toEqual(["e1", "e3"]);
    expect(at("$lookups.")).toBeUndefined();
    expect(at("$su")).toBeUndefined();
  });

  it("offers nothing in a number or where nothing matches", () => {
    expect(at("1")).toBeUndefined();
    expect(at("BGM.zz")).toBeUndefined();
    expect(at("NOPE.")).toBeUndefined();
  });

  it("replaces only the started name", () => {
    expect(suggest("BGM.e1.c + 1", 8, root, root)).toEqual({ from: 7, to: 8, options: ["c1"] });
  });

  it("writes a name between backquotes when it is not a plain one", () => {
    expect(written("e1")).toBe("e1");
    expect(written("unit price")).toBe("`unit price`");
  });

  it("follows the forEach around a field", async () => {
    const items = await contextValues(orders, ["SG25"]);
    expect(items).toHaveLength(2);
    expect([...pathTree(items).children.keys()]).toEqual(["LIN", "QTY"]);
    expect(await contextValues(orders, ["SG25", "QTY"])).toHaveLength(2);
    expect(await contextValues(orders, ["SG25["])).toEqual([]);
  });
});
