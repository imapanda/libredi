import { describe, expect, it } from "vitest";
import { hasMasked, isMasked, maskedSettings, maskedUrl, unmaskedSettings } from "./masked.ts";

const url = "https://user:pass@hooks.example.com:8443/services/very-secret?key=abc";

describe("an address, as an assistant reads it", () => {
  it("says where it goes, and nothing of its user, path or query", () => {
    expect(maskedUrl(url)).toMatch(/^https:\/\/hooks\.example\.com:8443\/…#[0-9a-f]{12}$/);
    expect(maskedUrl("sftp://u:p@host/in")).toMatch(/^sftp:\/\/host\/…#[0-9a-f]{12}$/);
    expect(maskedUrl("https://a b")).toMatch(/^…#[0-9a-f]{12}$/);
  });

  it("is masked wherever it is in the settings, and is kept when it is given back there", () => {
    const saved = {
      url,
      retries: 3,
      others: [{ at: `${url}&b` }, null, "plain / text"],
      note: `POST to ${url}, then to sftp://u:p@host/in.`,
      password: { stored: "password" },
    };
    const read = maskedSettings(saved);
    expect(JSON.stringify(read)).not.toMatch(/very-secret|pass@|u:p|key=/);
    expect(read).toMatchObject({
      url: "https://hooks.example.com:8443/…",
      note: "POST to https://hooks.example.com:8443/… then to sftp://host/…",
      retries: 3,
      password: { stored: "password" },
    });
    expect(unmaskedSettings(read, saved)).toEqual(saved);
    expect(hasMasked(read)).toBe(true);
    expect(hasMasked(saved)).toBe(false);
  });

  it("does not go where it was not: another setting, or an address of another host", () => {
    const masked = "https://hooks.example.com:8443/…";
    for (const moved of [
      { url: "https://other.example.com/in", header: masked },
      { url: { at: masked } },
      { others: [masked] },
      { url: "https://other.example.com/…" },
      { url: `${masked} ` },
    ]) {
      const wanted = unmaskedSettings(moved, { url });
      expect(JSON.stringify(wanted)).not.toContain("very-secret");
      expect(hasMasked(wanted)).toBe(true);
    }
  });

  it("is known for a masked one however it is written, and a text with an ellipsis is not one", () => {
    for (const text of ["https://a.example/…", "HTTPS://a.example/…/x", `${maskedUrl(url)} `]) {
      expect(isMasked(text), text).toBe(true);
    }
    for (const text of ["Orders…", "see the guide … page 3", url]) {
      expect(isMasked(text), text).toBe(false);
    }
  });

  it("is found in time in a text of 1 MiB, whatever it holds", () => {
    const size = 1024 * 1024;
    const texts = ["a.", "a-b+", "x://y…", "://", "https:", "… ://", "h"].map((part) =>
      part.repeat(size / part.length),
    );
    const started = performance.now();
    for (const text of [...texts, `…${"://a".repeat(size / 4)}`]) {
      const read = maskedSettings({ text });
      unmaskedSettings(read, { text });
      hasMasked({ text });
    }
    expect(performance.now() - started).toBeLessThan(10_000);
  });
});
