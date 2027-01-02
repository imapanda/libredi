import { describe, expect, it } from "vitest";
import { buildApp } from "./app.ts";
import { InMemoryTokenRepository } from "./auth/repository.ts";
import { TokenService } from "./auth/service.ts";
import { ConfigurationService } from "./configuration/service.ts";
import {
  digestedUrl,
  givenBack,
  hasMasked,
  isMasked,
  maskedSettings,
  maskedUrl,
} from "./masked.ts";

describe("what a caller who may not change a setting reads of it (#469)", () => {
  it("is where a web address goes, never its path, its query or its credentials", () => {
    expect(maskedUrl("https://hooks.example.com:8443/in/k3y?token=s3cret")).toBe(
      "https://hooks.example.com:8443/…",
    );
    expect(maskedUrl("https://edi:s3cret@hooks.example.com/")).toBe("https://hooks.example.com/…");
    expect(maskedUrl("https://")).toBe("…");
  });

  it("is every web address of the settings of an endpoint so, and the rest as it is", () => {
    const settings = {
      url: "https://hooks.example.com/in/k3y",
      fallbacks: [{ to: " HTTPS://backup.example.com/k3y" }, "http://[::1]:9000/k3y"],
      remote: "sftp://edi@sftp.example.com:2222/in/k3y",
      relative: "//hooks.example.com/in/k3y",
      host: "sftp.example.com",
      path: "/in/https",
      note: "ask: the partner",
      secret: { stored: "secret" },
      retries: 3,
      verify: true,
      nothing: null,
    };
    expect(maskedSettings(settings)).toEqual({
      ...settings,
      url: "https://hooks.example.com/…",
      remote: "sftp://sftp.example.com:2222/…",
      relative: "…",
      fallbacks: [{ to: "https://backup.example.com/…" }, "http://[::1]:9000/…"],
    });
  });

  it("is nothing of what was saved under the name of a secret, before it was refused", () => {
    expect(
      maskedSettings({
        bearer: "s3cret",
        tls: { privateKeyPem: "s3cret", verify: true },
        keys: [{ hmac: "s3cret" }],
        pw: { value: "s3cret" },
        auth: { type: "basic", user: "edi", value: "s3cret", other: { env: "NAME" } },
        login: { auth: ["s3cret"] },
        password: { stored: "password" },
        requirePassword: true,
        token: null,
        publicKey: "ssh-ed25519 AAAA",
      }),
    ).toEqual({
      bearer: "…",
      tls: { privateKeyPem: "…", verify: true },
      keys: [{ hmac: "…" }],
      pw: "…",
      auth: { type: "basic", user: "edi", value: "…", other: { env: "NAME" } },
      login: { auth: "…" },
      password: { stored: "password" },
      requirePassword: true,
      token: null,
      publicKey: "ssh-ed25519 AAAA",
    });
  });

  it("is so in the list of the endpoints, which an administrator reads whole", async () => {
    const tokens = new TokenService(new InMemoryTokenRepository());
    const configuration = new ConfigurationService();
    const url = "https://hooks.example.com/in/k3y?partner=7";
    await configuration.createEndpoint("test", {
      name: "hook",
      kind: "http-webhook",
      settings: { url, secret: { stored: "secret" } },
    });
    const app = buildApp({ tokens, configuration });
    for (const role of ["viewer", "operator", "admin"] as const) {
      const { secret } = await tokens.create({ name: role, role });
      const response = await app.inject({
        url: "/environments/test/endpoints",
        headers: { authorization: `Bearer ${secret}` },
      });
      expect(response.json().items[0].settings, role).toEqual({
        url: role === "admin" ? url : "https://hooks.example.com/…",
        secret: { stored: "secret" },
      });
    }
  });
});

const url = "https://user:pass@hooks.example.com:8443/services/very-secret?key=abc";

describe("an address, as an assistant reads it", () => {
  it("says where it goes, and nothing of its user, path or query", () => {
    expect(digestedUrl(url)).toMatch(/^https:\/\/hooks\.example\.com:8443\/…#[0-9a-f]{12}$/);
    expect(digestedUrl("sftp://u:p@host/in")).toMatch(/^sftp:\/\/host\/…#[0-9a-f]{12}$/);
    expect(digestedUrl("https://a b")).toMatch(/^…#[0-9a-f]{12}$/);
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
    expect(givenBack(read, saved)).toEqual(saved);
    expect(hasMasked(read)).toBe(true);
    expect(hasMasked(saved)).toBe(false);
  });

  it("is so of what was saved under the name of a secret, which is given back whole", () => {
    const saved = {
      auth: { type: "basic", user: "edi", value: "s3cret" },
      pw: { value: "s3cret" },
    };
    const read = maskedSettings({ ...saved, relative: "//host/k3y" });
    expect(JSON.stringify(read)).not.toMatch(/s3cret|k3y/);
    expect(givenBack(read, { ...saved, relative: "//host/k3y" })).toEqual({
      ...saved,
      relative: "//host/k3y",
    });
    const moved = givenBack({ note: "…", auth: { user: "…" } }, saved);
    expect(JSON.stringify(moved)).not.toContain("s3cret");
    expect(hasMasked(moved)).toBe(true);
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
      const wanted = givenBack(moved, { url });
      expect(JSON.stringify(wanted)).not.toContain("very-secret");
      expect(hasMasked(wanted)).toBe(true);
    }
  });

  it("is known for a masked one however it is written, and a text with an ellipsis is not one", () => {
    for (const text of ["https://a.example/…", "HTTPS://a.example/…/x", `${digestedUrl(url)} `]) {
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
      givenBack(read, { text });
      hasMasked({ text });
    }
    expect(performance.now() - started).toBeLessThan(10_000);
  });
});
