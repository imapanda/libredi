import { describe, expect, it } from "vitest";
import { buildApp } from "../app.ts";
import { InMemoryTokenRepository } from "../auth/repository.ts";
import { TokenService } from "../auth/service.ts";
import {
  AlertSettingsService,
  MemoryAlertOutbox,
  MemoryAlertSettingsRepository,
} from "./service.ts";

const SECRET = "s".repeat(32);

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
    { type: "email", to: ["ops@example.com"] },
    { type: "webhook", url: "https://hooks.example.com/libredi", secret: SECRET },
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
    });
  });

  it("are saved per environment, and never give a webhook secret back", async () => {
    const { call } = await setup();
    const saved = await call("PUT", "/environments/production/alert-settings", settings);
    expect(saved.statusCode).toBe(200);
    expect(saved.body).not.toContain(SECRET);
    expect(saved.json().channels).toEqual([
      { type: "email", to: ["ops@example.com"] },
      { type: "webhook", url: "https://hooks.example.com/libredi", secretSet: true },
    ]);
    const read = await call("GET", "/environments/production/alert-settings");
    expect(read.json()).toEqual(saved.json());
    const test = await call("GET", "/environments/test/alert-settings");
    expect(test.json().channels).toEqual([]);
  });

  it("show the whole address of a webhook to administrators only (#149)", async () => {
    const { call, viewer } = await setup();
    await call("PUT", "/environments/test/alert-settings", {
      failed: true,
      stuckAfterMinutes: 60,
      acknowledgementWithinMinutes: null,
      consoleUrl: "https://libredi.example.com",
      channels: [
        { type: "webhook", url: "https://hooks.example.com/services/T0/B0/k3y", secret: SECRET },
      ],
    });
    // The path of a webhook is often its credential: others see where it goes, not how.
    const read = await call("GET", "/environments/test/alert-settings", undefined, viewer);
    expect(read.json().channels).toEqual([
      { type: "webhook", url: "https://hooks.example.com/…", secretSet: true },
    ]);
    expect(read.body).not.toContain("k3y");
    const admin = await call("GET", "/environments/test/alert-settings");
    expect(admin.json().channels[0].url).toBe("https://hooks.example.com/services/T0/B0/k3y");
  });

  it("keep the secret of a webhook sent without one, and need one for a new webhook", async () => {
    const { call, outbox } = await setup();
    await call("PUT", "/environments/test/alert-settings", settings);
    const kept = await call("PUT", "/environments/test/alert-settings", {
      ...settings,
      channels: [{ type: "webhook", url: "https://hooks.example.com/libredi" }],
    });
    expect(kept.statusCode).toBe(200);
    await call("POST", "/environments/test/alert-settings/test");
    expect(outbox.sent[0]?.channel).toEqual({
      type: "webhook",
      url: "https://hooks.example.com/libredi",
      secret: SECRET,
    });

    const fresh = await call("PUT", "/environments/test/alert-settings", {
      ...settings,
      channels: [{ type: "webhook", url: "https://other.example.com/hook" }],
    });
    expect(fresh.statusCode).toBe(400);
    expect(fresh.json().detail).toMatch(/a new webhook needs a secret/);
  });

  it("are refused with every problem the alerts package finds", async () => {
    const { call } = await setup();
    const response = await call("PUT", "/environments/test/alert-settings", {
      ...settings,
      channels: [
        { type: "email", to: ["not an address"] },
        { type: "webhook", url: "http://hooks.example.com/libredi", secret: SECRET },
      ],
    });
    expect(response.statusCode).toBe(400);
    expect(response.headers["content-type"]).toMatch(/problem\+json/);
    expect(response.json().detail).toMatch(/channels\[0\].*channels\[1\]/s);
    const unchanged = await call("GET", "/environments/test/alert-settings");
    expect(unchanged.json().channels).toEqual([]);
  });

  it("are changed and tested by administrators only", async () => {
    const { call, viewer, outbox } = await setup();
    const put = await call("PUT", "/environments/test/alert-settings", settings, viewer);
    expect(put.statusCode).toBe(403);
    const test = await call("POST", "/environments/test/alert-settings/test", undefined, viewer);
    expect(test.statusCode).toBe(403);
    expect(outbox.sent).toEqual([]);
  });

  it("send a test alert to every channel, or 409 without one", async () => {
    const { call, outbox } = await setup();
    const none = await call("POST", "/environments/production/alert-settings/test");
    expect(none.statusCode).toBe(409);
    await call("PUT", "/environments/production/alert-settings", settings);
    const sent = await call("POST", "/environments/production/alert-settings/test");
    expect(sent.statusCode).toBe(202);
    expect(sent.json()).toEqual({ id: expect.stringMatching(/^test-/), channels: 2 });
    expect(outbox.sent.map((alert) => alert.channel.type)).toEqual(["email", "webhook"]);
    expect(new Set(outbox.sent.map((alert) => alert.id)).size).toBe(1);
  });

  it("refuse an environment the token does not have, known or not (#274: fail closed)", async () => {
    const { call } = await setup();
    expect((await call("GET", "/environments/staging/alert-settings")).statusCode).toBe(403);
  });
});
