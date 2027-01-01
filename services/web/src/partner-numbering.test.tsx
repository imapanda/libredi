import { createMemoryHistory } from "@tanstack/react-router";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import axe from "axe-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.tsx";
import { referenceOf } from "./routes/PartnerNumbering.tsx";
import { fakeApi } from "./test-api.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

const NAME = "Numbers of the interchanges to “Sample Retail”";

async function openPanel(api: ReturnType<typeof fakeApi>, role: "viewer" | "admin" = "admin") {
  api.config.partners.push({
    id: "7",
    environment: "test",
    name: "Sample Retail",
    active: true,
    identifiers: [],
    createdAt: "2030-10-01T10:00:00.000Z",
    updatedAt: "2030-10-01T10:00:00.000Z",
  });
  const history = createMemoryHistory({ initialEntries: ["/partners"] });
  render(<App baseUrl="/api" fetch={api.fetch} history={history} language="en" />);
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("API token"), api.add("someone", role));
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  await screen.findByRole("rowheader", { name: "Sample Retail" });
  if (role === "viewer") return { user, panel: undefined as never };
  await user.click(screen.getByRole("button", { name: "Change the partner “Sample Retail”" }));
  const panel = within(await screen.findByRole("region", { name: NAME }));
  await panel.findByLabelText("Next number");
  return { user, panel };
}

describe("the numbers of the interchanges to a partner (#784)", () => {
  it("warns that the first one is number 1, and goes on from another provider's", async () => {
    const api = fakeApi();
    const { user, panel } = await openPanel(api);
    expect(panel.getByText(/the first one will be number 1/)).toBeTruthy();
    expect(panel.getByRole("status").textContent).toBe(
      "The next interchange will have the reference 1",
    );

    await user.clear(panel.getByLabelText("Next number"));
    await user.type(panel.getByLabelText("Next number"), "4712");
    await user.type(panel.getByLabelText("Prefix"), "ic");
    await user.clear(panel.getByLabelText("Digits"));
    await user.type(panel.getByLabelText("Digits"), "6");
    expect(panel.getByRole("status").textContent).toContain("IC004712");
    await user.click(panel.getByRole("button", { name: "Save the numbers" }));
    expect(
      await panel.findByText(/Saved. The next interchange will have the reference/),
    ).toBeTruthy();
    expect(panel.getByText(/they can still be changed/)).toBeTruthy();
    expect(api.config.numberingPuts).toEqual([{ prefix: "IC", width: 6, next: 4712 }]);

    const results = await axe.run(document.documentElement, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"] },
      rules: { "color-contrast": { enabled: false } },
    });
    expect(results.violations.map((violation) => violation.id)).toEqual([]);
  });

  it("changes how a number is written without giving the number, which may have moved since", async () => {
    const api = fakeApi();
    api.config.numbering["7"] = { prefix: "IC", width: 4, next: 9999, state: "used" };
    const { user, panel } = await openPanel(api);
    expect(panel.getByText(/can only go forward/)).toBeTruthy();
    api.config.numbering["7"] = { prefix: "IC", width: 4, next: 10_004, state: "used" };
    await user.clear(panel.getByLabelText("Digits"));
    await user.type(panel.getByLabelText("Digits"), "6");
    await user.click(panel.getByRole("button", { name: "Save the numbers" }));
    expect(await panel.findByText("IC010004")).toBeTruthy();
    expect(api.config.numberingPuts).toEqual([{ prefix: "IC", width: 6 }]);
  });

  it("says why a number is refused, and saves nothing that makes no reference", async () => {
    const api = fakeApi();
    api.config.numbering["7"] = { prefix: "", width: 0, next: 500, state: "used" };
    const { user, panel } = await openPanel(api);
    await user.clear(panel.getByLabelText("Next number"));
    await user.type(panel.getByLabelText("Next number"), "499");
    await user.click(panel.getByRole("button", { name: "Save the numbers" }));
    expect((await panel.findByRole("alert")).textContent).toContain("is number 500");

    await user.clear(panel.getByLabelText("Digits"));
    await user.type(panel.getByLabelText("Digits"), "2");
    expect(panel.getByRole("status").textContent).toContain("This makes no reference");
    const save = panel.getByRole("button", { name: "Save the numbers" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
  });

  it("is for administrators: a viewer changes no partner", async () => {
    await openPanel(fakeApi(), "viewer");
    expect(screen.queryByRole("region", { name: NAME })).toBeNull();
  });

  it.each([
    ["production has no such partner yet", undefined, true],
    ["nobody set them there", "unset", true],
    ["someone set them", "set", false],
    ["interchanges left already", "used", false],
  ] as const)("are spoken of before a promotion when %s: %j", async (_why, state, told) => {
    const api = fakeApi();
    const stamp = { createdAt: "2030-10-01T10:00:00.000Z", updatedAt: "2030-10-01T10:00:00.000Z" };
    const partner = { name: "Sample Retail", active: true, identifiers: [], ...stamp };
    api.config.partners.push({ ...partner, id: "7", environment: "test" });
    if (state !== undefined) {
      api.config.partners.push({ ...partner, id: "8", environment: "production" });
      api.config.numbering["8"] = { prefix: "", width: 0, next: 1, state };
    }
    api.config.flows.push({
      id: "10",
      environment: "test",
      partnerId: "7",
      name: "Orders",
      direction: "inbound",
      syntax: "edifact",
      messageType: "ORDERS",
      messageVersion: "D96A",
      associationCode: "",
      sourceEndpointId: null,
      destinationEndpointId: null,
      validation: "strict",
      acknowledgement: "none",
      settings: {},
      enabled: true,
      mappings: [],
      ...stamp,
    });
    const history = createMemoryHistory({ initialEntries: ["/flows/10/promotion"] });
    render(<App baseUrl="/api" fetch={api.fetch} history={history} language="en" />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("API token"), api.add("someone", "admin"));
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    const NOTICE = /the interchanges to “Sample Retail” start at number 1/;
    if (told) expect(await screen.findByText(NOTICE)).toBeTruthy();
    else {
      await vi.waitFor(() =>
        expect(api.calls).toContain("GET /api/environments/production/partners/8/numbering"),
      );
      await screen.findByRole("table", { name: "Differences between test and production" });
      expect(screen.queryByText(NOTICE)).toBeNull();
    }
  });

  it.each([
    ["", 0, "1", "1"],
    ["IC", 6, "4712", "IC004712"],
    ["IC", 6, "004712", "IC004712"],
    ["ABCDEFGH", 6, "1", "ABCDEFGH000001"],
    ["ABCDEFGH", 0, "1234567", undefined],
    ["", 3, "1000", undefined],
    ["", 0, "0", undefined],
    ["", 0, "", undefined],
    ["", 0, "1.5", undefined],
    ["I C", 0, "1", undefined],
  ])("writes %j, %i digits, number %j as %j", (prefix, width, next, reference) => {
    expect(referenceOf(prefix, width, next)).toBe(reference);
  });
});
