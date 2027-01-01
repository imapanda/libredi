import { describe, expect, it } from "vitest";
import { buildApp } from "./app.ts";
import { InMemoryTokenRepository } from "./auth/repository.ts";
import { TokenService } from "./auth/service.ts";
import { ConfigurationService } from "./configuration/service.ts";
import { maskedSettings, maskedUrl } from "./masked.ts";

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
      fallbacks: [{ to: "https://backup.example.com/…" }, "http://[::1]:9000/…"],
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
