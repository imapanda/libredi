import { describe, expect, it } from "vitest";
import { readTransactionSets, serialize, type TransactionSet } from "./index.ts";
import { bytesOf, GS, interchange, isa, textOf, thrown } from "./testing/helpers.ts";

const read = (text: string, options = {}): TransactionSet[] => [
  ...readTransactionSets(bytesOf(text), options),
];

describe("readTransactionSets", () => {
  it("gives each transaction set with its segments, its group and its bytes", () => {
    const text = interchange([GS, "ST*Q50*0001", "QHD*PO-0001", "SE*3*0001", "GE*1*1"]);
    const [set, ...others] = read(text);
    expect(others).toEqual([]);
    expect(set?.segmentCount).toBe(3);
    expect(set?.segments.map((s) => [s.number, s.tag])).toEqual([
      [3, "ST"],
      [4, "QHD"],
      [5, "SE"],
    ]);
    expect(set?.gs?.text(1)).toBe("QQQ");
    expect(set?.se?.text(1)).toBe("3");
    expect(set?.segment(1)?.text(1)).toBe("PO-0001");
    expect([set?.segment(-1), set?.segment(3), set?.segment(0.5)]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    expect(textOf(serialize(set as TransactionSet))).toBe("ST*Q50*0001~QHD*PO-0001~SE*3*0001~");
    expect(textOf(serialize(set?.segment(1) as never))).toBe("QHD*PO-0001~");
  });

  it.each(["ST*Q50*0002~SE*2*0002", "GE*1*1", "GS*QQQ", "IEA*1*000000001", isa()])(
    "ends one without SE at the next envelope segment, %s",
    (next) => {
      const [set] = read(`${isa()}~${GS}~ST*Q50*0001~QHD*1~${next}~`);
      expect(set).toMatchObject({ segmentCount: 2, se: null });
      expect(textOf(serialize(set as TransactionSet))).toBe("ST*Q50*0001~QHD*1~");
    },
  );

  it("gives one that the end of the file leaves without SE, between two segments", () => {
    expect(read(`${isa()}~${GS}~ST*Q50*0001~QHD*1~`)).toMatchObject([
      { segmentCount: 2, se: null },
    ]);
  });

  it("gives one that is in no group, and passes over what is in no transaction set", () => {
    const sets = read(
      interchange([
        "ST*Q50*0001",
        "SE*2*0001",
        "QTX*LOST",
        GS,
        "GE*0*1",
        "ST*Q50*0002",
        "SE*2*0002",
      ]),
    );
    expect(sets.map((set) => [set.st.text(2), set.gs])).toEqual([
      ["0001", null],
      ["0002", null],
    ]);
  });

  it("keeps the sets it gave: each has its own list of segments", () => {
    const body = [
      "ST*Q50*0001",
      "QHD*1",
      "SE*3*0001",
      "ST*Q50*0002",
      "QHD*2",
      "QHD*3",
      "SE*4*0002",
    ];
    const [first, second] = read(interchange([GS, ...body, "GE*2*1"]));
    expect(first?.segments.map((s) => s.text(1))).toEqual(["Q50", "1", "3"]);
    expect(second?.segments.map((s) => s.text(1))).toEqual(["Q50", "2", "3", "4"]);
  });

  it("stops on one with too many segments for the budget, and says where it starts", () => {
    // 4096 bytes are 512 segments.
    const set = (segments: number): string =>
      interchange([GS, "ST*Q50*0001", ...Array(segments - 2).fill("QX"), "SE*1*0001", "GE*1*1"]);
    expect(read(set(512), { memoryBudget: 4096 })[0]?.segmentCount).toBe(512);
    const error = thrown(() => read(set(513), { memoryBudget: 4096 }));
    expect(error).toMatchObject({
      code: "TRANSACTION_SET_TOO_LARGE",
      segment: 3,
      tag: "ST",
      offset: 106 + GS.length + 1,
    });
    expect(read(set(100_000))[0]?.segmentCount).toBe(100_000);
  });

  it("refuses a budget that is not valid when it is called", () => {
    for (const memoryBudget of [0, 4095, 5000.5, Number.NaN, 2 ** 31 + 1]) {
      expect(() => readTransactionSets(new Uint8Array(), { memoryBudget })).toThrow(RangeError);
    }
  });
});
