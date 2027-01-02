import { describe, expect, it } from "vitest";
import { SECRET, settings } from "./fixtures.ts";
import { checkNewSettings, checkSettings, consoleUrlProblem } from "./settings.ts";

describe("alert settings", () => {
  it("accepts the documented settings", () => {
    expect(checkSettings(settings)).toEqual([]);
    expect(
      checkSettings({
        ...settings,
        stuckAfterMinutes: null,
        acknowledgementWithinMinutes: null,
        channels: [],
      }),
    ).toEqual([]);
  });

  it.each([
    ["a delay of zero", { stuckAfterMinutes: 0 }, "stuckAfterMinutes must be a whole number"],
    [
      "a fractional delay",
      { acknowledgementWithinMinutes: 1.5 },
      "acknowledgementWithinMinutes must be",
    ],
    ["a delay over a week", { stuckAfterMinutes: 10081 }, "stuckAfterMinutes must be"],
    [
      "a console that is not a web address",
      { consoleUrl: "javascript:alert(1)" },
      "consoleUrl must be an http",
    ],
    [
      "a console address with a query",
      { consoleUrl: "https://example.com/?a=b" },
      "must not have a query",
    ],
    [
      "an email channel without addresses",
      { channels: [{ type: "email", to: [] }] },
      "needs an address",
    ],
    [
      "an address that would add a header",
      { channels: [{ type: "email", to: ["a@example.com\r\nBcc: b@example.net"] }] },
      "is not an email address",
    ],
    [
      "a webhook over plain http to another machine",
      { channels: [{ type: "webhook", url: "http://hooks.example.com/x", secret: SECRET }] },
      "must use https",
    ],
    [
      "a webhook with credentials in its address",
      {
        channels: [
          { type: "webhook", url: "https://user:pass@hooks.example.com/x", secret: SECRET },
        ],
      },
      "must not hold credentials",
    ],
    [
      "a short webhook secret",
      { channels: [{ type: "webhook", url: "https://hooks.example.com/x", secret: "short" }] },
      "at least 32 characters",
    ],
    [
      "a webhook address that is not one",
      { channels: [{ type: "webhook", url: "hooks", secret: SECRET }] },
      "not an http",
    ],
  ] as const)("refuses %s", (_label, change, problem) => {
    const problems = checkSettings({ ...settings, ...change } as typeof settings);
    expect(problems.join("\n")).toContain(problem);
  });

  it("checks email addresses quickly, whatever their length", () => {
    const slow = `!@!.${"!.".repeat(50_000)}`;
    const started = performance.now();
    expect(checkSettings({ ...settings, channels: [{ type: "email", to: [slow] }] })).toHaveLength(
      1,
    );
    expect(performance.now() - started).toBeLessThan(100);
    const accepted = ["a@example.com", "first.last+edi@sub.example.co.uk"];
    const refused = [
      "a@b",
      "@example.com",
      "a@@example.com",
      "a@example..com",
      "a@example.com.",
      "a b@example.com",
    ];
    expect(checkSettings({ ...settings, channels: [{ type: "email", to: accepted }] })).toEqual([]);
    for (const address of refused) {
      expect(
        checkSettings({ ...settings, channels: [{ type: "email", to: [address] }] }),
      ).toHaveLength(1);
    }
  });

  it("lets a local relay receive webhooks over http", () => {
    const local = { type: "webhook", url: "http://127.0.0.1:9000/alerts", secret: SECRET } as const;
    expect(checkSettings({ ...settings, channels: [local] })).toEqual([]);
  });
});

describe("the address of the console in alerts (#634)", () => {
  it.each(["https://libredi.example.com", "https://libredi.example.com:8443/console/"])(
    "may be %s",
    (consoleUrl) => {
      expect(checkNewSettings({ ...settings, consoleUrl })).toEqual([]);
    },
  );

  it.each(["http://localhost:8080", "http://127.0.0.1:8080", "http://[::1]:8080"])(
    "may be %s, on the machine itself",
    (consoleUrl) => {
      expect(checkNewSettings({ ...settings, consoleUrl })).toEqual([]);
    },
  );

  it.each([
    ["http://libredi.example.com", "consoleUrl must use https"],
    ["http://127.0.0.1.example.com", "consoleUrl must use https"],
    ["http://localhost@libredi.example.com", "consoleUrl must use https"],
    ["https://edi:secret@libredi.example.com", "consoleUrl must not hold credentials"],
    ["https://libredi.example.com@example.net", "consoleUrl must not hold credentials"],
  ])("is not saved as %s", (consoleUrl, problem) => {
    const problems = checkNewSettings({ ...settings, consoleUrl });
    expect(problems).toEqual([expect.stringContaining(problem)]);
    expect(problems.join()).not.toContain("secret");
    // Saved before the rule, they still alert.
    expect(checkSettings({ ...settings, consoleUrl })).toEqual([]);
  });

  it("is refused once when it is no web address", () => {
    expect(checkNewSettings({ ...settings, consoleUrl: "console" })).toEqual([
      "consoleUrl must be an http or https address",
    ]);
    expect(consoleUrlProblem("console")).toBeUndefined();
  });
});
