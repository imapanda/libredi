import { describe, expect, it } from "vitest";
import { checkApiAddress } from "./api-address.ts";

describe("the address of the api", () => {
  it.each([
    "https://edi.example.com/api",
    "http://localhost:8080",
    "http://127.0.0.1:8080/api",
    "http://127.8.0.1",
    "http://[::1]:8080",
  ])("takes %s", (api) => {
    expect(() => checkApiAddress(api, false)).not.toThrow();
  });

  it.each([
    "http://edi.example.com/api",
    "http://10.0.0.5:8080",
    "http://localhost.example.com",
    "http://127.0.0.1.example.com",
    "http://0.0.0.0:8080",
  ])("sends no token in the clear to %s, unless someone says so", (api) => {
    expect(() => checkApiAddress(api, false)).toThrow(/--allow-http$/);
    expect(() => checkApiAddress(api, true)).not.toThrow();
  });

  it.each(["edi.example.com", "ftp://localhost", "file:///etc/passwd", "", "http://"])(
    "refuses %j",
    (api) => {
      expect(() => checkApiAddress(api, true)).toThrow("must be an http or https URL");
    },
  );

  it("refuses an address that holds a password, and does not repeat it", () => {
    for (const api of ["https://me:tulip@edi.example.com", "https://tulip@edi.example.com"]) {
      expect(() => checkApiAddress(api, true)).toThrow(/^(?!.*tulip).*must not hold a user/);
    }
  });
});
