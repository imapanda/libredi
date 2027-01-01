import { describe, expect, it } from "vitest";
import { hasMasked, maskedSettings, maskedUrl, unmaskedSettings } from "./masked.ts";

const url = "https://user:pass@hooks.example.com:8443/services/very-secret?key=abc";

describe("an address, as an assistant reads it", () => {
  it("says where it goes, and nothing of its user, path or query", () => {
    expect(maskedUrl(url)).toMatch(/^https:\/\/hooks\.example\.com:8443\/…#[0-9a-f]{12}$/);
    expect(maskedUrl("sftp://u:p@host/in")).toMatch(/^sftp:\/\/host\/…#[0-9a-f]{12}$/);
    expect(maskedUrl("https://a b")).toMatch(/^…#[0-9a-f]{12}$/);
  });

  it("is masked wherever it is in the settings, and is saved as it was when given back", () => {
    const saved = {
      url,
      retries: 3,
      others: [{ at: `${url}&b` }, null, "plain / text"],
      password: { stored: "password" },
    };
    const read = maskedSettings(saved);
    expect(JSON.stringify(read)).not.toMatch(/very-secret|pass@|key=/);
    expect(read).toMatchObject({ retries: 3, password: { stored: "password" } });
    expect(unmaskedSettings(read, saved)).toEqual(saved);
    expect(hasMasked(read)).toBe(true);
    expect(hasMasked(saved)).toBe(false);
  });

  it("is not taken for another", () => {
    const elsewhere = maskedSettings({ url: "https://hooks.example.com/other" });
    expect(hasMasked(unmaskedSettings(elsewhere, { url }))).toBe(true);
    // As a role that reads no whole address reads it from the api.
    expect(hasMasked({ url: "https://hooks.example.com/…" })).toBe(true);
  });
});
