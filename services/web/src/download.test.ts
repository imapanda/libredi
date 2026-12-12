import { describe, expect, it } from "vitest";
import { safeFileName } from "./download.ts";

describe("the name a file is saved under", () => {
  it("is the last part of the name given, without what could name another file", () => {
    expect(safeFileName("orders-42.edi")).toBe("orders-42.edi");
    expect(safeFileName("Orders été.csv")).toBe("Orders été.csv");
    expect(safeFileName("../../etc/passwd")).toBe("passwd");
    expect(safeFileName("C:\\Windows\\evil.bat")).toBe("evil.bat");
    expect(safeFileName("..hidden")).toBe("hidden");
    expect(safeFileName("a\u0000b\r\nc.edi")).toBe("a_b__c.edi");
    expect(safeFileName('re<po>rt:"x"|?*.edi')).toBe("re_po_rt__x____.edi");
    expect(safeFileName("")).toBe("file");
    expect(safeFileName("...")).toBe("file");
    expect(safeFileName(`${"a".repeat(300)}.edi`)).toHaveLength(200);
    // An extension disguised by a direction mark, a hidden character, a trailing dot.
    expect(safeFileName("invoice\u202Efdp.exe")).toBe("invoicefdp.exe");
    expect(safeFileName("orders\u200B.edi")).toBe("orders.edi");
    expect(safeFileName("orders.edi. ")).toBe("orders.edi");
    // Names Windows keeps for devices.
    expect(safeFileName("CON")).toBe("_CON");
    expect(safeFileName("aux.txt")).toBe("_aux.txt");
    expect(safeFileName("com1.edi")).toBe("_com1.edi");
    expect(safeFileName("console.edi")).toBe("console.edi");
    expect(safeFileName("CON .txt")).toBe("_CON .txt");
    expect(safeFileName("nul.tar.gz")).toBe("_nul.tar.gz");
  });
});
