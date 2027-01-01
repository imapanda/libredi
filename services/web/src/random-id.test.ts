import { afterEach, describe, expect, it, vi } from "vitest";
import { randomId } from "./random-id.ts";

describe("randomId", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("is a UUID where the browser has randomUUID", () => {
    expect(randomId()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it("still makes distinct keys of the characters the api accepts in an insecure context", () => {
    // Plain HTTP at a host name that is not localhost: crypto.randomUUID is not there.
    const real = globalThis.crypto;
    vi.stubGlobal("crypto", { getRandomValues: real.getRandomValues.bind(real) });
    const first = randomId();
    expect(first).toMatch(/^[0-9a-f]{32}$/);
    expect(randomId()).not.toBe(first);
  });
});
