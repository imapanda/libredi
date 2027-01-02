import { describe, expect, it, vi } from "vitest";
import { installTrustedTypes, ownScript } from "./trusted-types.ts";

describe("the addresses of scripts (#673)", () => {
  it("are those of the console only", () => {
    const origin = "https://edi.example.org";
    expect(ownScript("/assets/check.worker-1a2b.js", origin)).toBe("/assets/check.worker-1a2b.js");
    expect(ownScript(`${origin}/assets/a.js`, origin)).toBe(`${origin}/assets/a.js`);
    for (const other of [
      "https://evil.example.com/a.js",
      "//evil.example.com/a.js",
      "data:text/javascript,alert(1)",
      "blob:https://evil.example.com/1",
      "javascript:alert(1)",
    ]) {
      expect(() => ownScript(other, origin), other).toThrow(TypeError);
    }
  });

  it("go through the policy the browser applies by itself, which makes no HTML and no script", () => {
    const createPolicy = vi.fn();
    installTrustedTypes({ createPolicy });
    expect(createPolicy).toHaveBeenCalledOnce();
    const [name, rules] = createPolicy.mock.calls[0] as [string, Record<string, unknown>];
    expect(name).toBe("default");
    // A rule that is not there refuses: nothing of the console gives HTML or a script as text.
    expect(Object.keys(rules)).toEqual(["createScriptURL"]);
  });

  it("are left alone by a browser without Trusted Types", () => {
    expect(() => installTrustedTypes(undefined)).not.toThrow();
  });
});
