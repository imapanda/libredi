// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SFTPGO_SOURCE, SFTPGO_VERSION } from "./licences.ts";

describe("the licence notices", () => {
  it("link the source of the SFTPGo version the stack runs", () => {
    const compose = readFileSync(new URL("../../../compose.yaml", import.meta.url), "utf8");
    const image = /image: drakkan\/sftpgo:(v[0-9.]+)-alpine@/.exec(compose)?.[1];
    expect(image).toBe(SFTPGO_VERSION);
    expect(SFTPGO_SOURCE).toBe(`https://github.com/drakkan/sftpgo/tree/${image}`);
  });
});
