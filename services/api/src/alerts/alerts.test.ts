import { describe, expect, it } from "vitest";
import { buildApp } from "../app.ts";
import { InMemoryTokenRepository } from "../auth/repository.ts";
import { TokenService } from "../auth/service.ts";
import {
  AlertSettingsService,
  MemoryAlertOutbox,
  MemoryAlertSettingsRepository,
} from "./service.ts";

async function setup() {
  const tokens = new TokenService(new InMemoryTokenRepository());
  const admin = (
    await tokens.create({ name: "admin", role: "admin", environments: ["test", "production"] })
  ).secret;
  const viewer = (
    await tokens.create({ name: "viewer", role: "viewer", environments: ["test", "production"] })
  ).secret;
  const outbox = new MemoryAlertOutbox();
  const alerts = new AlertSettingsService(new MemoryAlertSettingsRepository(), outbox);
  const app = buildApp({ tokens, alerts });
  const call = (method: "GET" | "PUT" | "POST", url: string, payload?: object, token = admin) =>
    app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${token}` },
      ...(payload === undefined ? {} : { payload }),
    });
  return { app, call, viewer, outbox };
}

const settings = {
  failed: true,
  stuckAfterMinutes: 30,
  acknowledgementWithinMinutes: 120,
  consoleUrl: "https://libredi.example.com",
  channels: [
    { type: "email", to: ["ops@example.com"], endpoint: "alerts-mail" },
    { type: "webhook", url: "https://hooks.example.com/libredi", endpoint: "alerts-hook" },
  ],
};

describe("alert settings", () => {
  it("start from the defaults, and are read by anyone signed in", async () => {
    const { call, viewer } = await setup();
    const response = await call(
      "GET",
      "/environments/production/alert-settings",
      undefined,
      viewer,
    );
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      environment: "production",
      failed: true,
      stuckAfterMinutes: 60,
      acknowledgementWithinMinutes: null,
      consoleUrl: "http://localhost:8080",
      channels: [],
      // Never saved: the worker alerts from its file.
      savedAt: null,
    });
  });

  it("are saved per environment, each channel with the endpoint that sends it", async () => {
    const { call } = await setup();
    const saved = await call("PUT", "/environments/production/alert-settings", settings);
    expect(saved.statusCode).toBe(200);
    expect(saved.json().channels).toEqual(settings.channels);
    expect(Date.parse(saved.json().savedAt)).not.toBeNaN();
    const read = await call("GET", "/environments/production/alert-settings");
    expect(read.json()).toEqual(saved.json());
    const test = await call("GET", "/environments/test/alert-settings");
    expect(test.json().channels).toEqual([]);
  });

  it("show the whole address of a webhook to administrators only (#149)", async () => {
    const { call, viewer } = await setup();
    await call("PUT", "/environments/test/alert-settings", {
      ...settings,
      channels: [
        {
          type: "webhook",
          url: "https://hooks.example.com/services/T0/B0/k3y",
          endpoint: "alerts-hook",
        },
        {
          type: "email",
          to: ["ops@example.com", "on-call@example.com", "desk@example.org"],
          endpoint: "alerts-mail",
        },
      ],
    });
    // The path of a webhook is often its credential: others see where it goes, not how.
    const read = await call("GET", "/environments/test/alert-settings", undefined, viewer);
    expect(read.json().channels).toEqual([
      { type: "webhook", url: "https://hooks.example.com/…", endpoint: "alerts-hook" },
      // Nor who is told (#469): the domains.
      { type: "email", to: ["…@example.com", "…@example.org"], endpoint: "alerts-mail" },
    ]);
    expect(read.body).not.toContain("k3y");
    expect(read.body).not.toMatch(/ops|on-call|desk/);
    const admin = await call("GET", "/environments/test/alert-settings");
    expect(admin.json().channels[0].url).toBe("https://hooks.example.com/services/T0/B0/k3y");
    expect(admin.json().channels[1].to).toHaveLength(3);
  });

  it("need the endpoint of each channel, and take no secret: the endpoint holds it", async () => {
    const { call } = await setup();
    const noEndpoint = await call("PUT", "/environments/test/alert-settings", {
      ...settings,
      channels: [{ type: "webhook", url: "https://hooks.example.com/libredi" }],
    });
    expect(noEndpoint.statusCode).toBe(400);
    const withSecret = await call("PUT", "/environments/test/alert-settings", {
      ...settings,
      channels: [
        {
          type: "webhook",
          url: "https://hooks.example.com/libredi",
          endpoint: "alerts-hook",
          secret: "s".repeat(32),
        },
      ],
    });
    expect(withSecret.statusCode).toBe(400);
    const badName = await call("PUT", "/environments/test/alert-settings", {
      ...settings,
      channels: [{ type: "email", to: ["ops@example.com"], endpoint: "Alerts Mail" }],
    });
    expect(badName.statusCode).toBe(400);
    expect((await call("GET", "/environments/test/alert-settings")).json().savedAt).toBeNull();
  });

  it("are refused with every problem the alerts package finds", async () => {
    const { call } = await setup();
    const response = await call("PUT", "/environments/test/alert-settings", {
      ...settings,
      channels: [
        { type: "email", to: ["not an address"], endpoint: "alerts-mail" },
        { type: "webhook", url: "http://hooks.example.com/libredi", endpoint: "alerts-hook" },
      ],
    });
    expect(response.statusCode).toBe(400);
    expect(response.headers["content-type"]).toMatch(/problem\+json/);
    expect(response.json().detail).toMatch(/channels\[0\].*channels\[1\]/s);
    const unchanged = await call("GET", "/environments/test/alert-settings");
    expect(unchanged.json().channels).toEqual([]);
  });

  it("link to a console reached over https, or on the machine itself (#634)", async () => {
    const { call } = await setup();
    const save = (consoleUrl: string) =>
      call("PUT", "/environments/test/alert-settings", { ...settings, consoleUrl });
    for (const consoleUrl of [
      "http://libredi.example.com",
      "https://edi:s3cret@libredi.example.com",
    ]) {
      const refused = await save(consoleUrl);
      expect(refused.statusCode, consoleUrl).toBe(400);
      expect(refused.json().detail).toMatch(/consoleUrl must/);
      expect(refused.body).not.toContain("s3cret");
    }
    // The defaults can be saved as they are.
    const { consoleUrl } = (await call("GET", "/environments/test/alert-settings")).json();
    expect(consoleUrl).toBe("http://localhost:8080");
    expect((await save(consoleUrl)).statusCode).toBe(200);
  });

  it("are changed and tested by administrators only", async () => {
    const { call, viewer, outbox } = await setup();
    const put = await call("PUT", "/environments/test/alert-settings", settings, viewer);
    expect(put.statusCode).toBe(403);
    const test = await call("POST", "/environments/test/alert-settings/test", undefined, viewer);
    expect(test.statusCode).toBe(403);
    expect(outbox.requested).toEqual([]);
  });

  it("ask a test alert for the saved channels, which the worker sends, or 409 without one", async () => {
    const { call, outbox } = await setup();
    const none = await call("POST", "/environments/production/alert-settings/test");
    expect(none.statusCode).toBe(409);
    await call("PUT", "/environments/production/alert-settings", { ...settings, channels: [] });
    const noChannel = await call("POST", "/environments/production/alert-settings/test");
    expect(noChannel.statusCode).toBe(409);
    await call("PUT", "/environments/production/alert-settings", settings);
    const sent = await call("POST", "/environments/production/alert-settings/test");
    expect(sent.statusCode).toBe(202);
    // The event id its receivers see, as an incident's.
    expect(sent.json()).toEqual({ id: expect.stringMatching(/^[0-9a-f]{64}$/), channels: 2 });
    expect(outbox.requested).toEqual([{ id: sent.json().id, environment: "production" }]);
    // One waits for the next sweep: another is refused until it is taken.
    const again = await call("POST", "/environments/production/alert-settings/test");
    expect(again.statusCode).toBe(409);
    expect(again.json().detail).toMatch(/already waits for the next sweep/);
  });

  it("refuse an environment the token does not have, known or not (#274: fail closed)", async () => {
    const { call } = await setup();
    expect((await call("GET", "/environments/staging/alert-settings")).statusCode).toBe(403);
  });
});
