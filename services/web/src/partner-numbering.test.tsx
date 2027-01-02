import { createMemoryHistory } from "@tanstack/react-router";
import { act, render, screen, within } from "@testing-library/react";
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
    expect(panel.getByText("The next interchange will have the reference").textContent).toBe(
      "The next interchange will have the reference 1",
    );

    await user.clear(panel.getByLabelText("Next number"));
    await user.type(panel.getByLabelText("Next number"), "4712");
    await user.type(panel.getByLabelText("Prefix"), "ic");
    await user.clear(panel.getByLabelText("Digits"));
    await user.type(panel.getByLabelText("Digits"), "6");
    expect(panel.getByText("IC004712")).toBeTruthy();
    await user.click(panel.getByRole("button", { name: "Save the numbers" }));
    expect(await panel.findByText("The numbers are saved.")).toBeTruthy();
    expect(panel.getByRole("status").textContent).toBe("The numbers are saved.");
    expect(panel.getByText(/they can still be changed/)).toBeTruthy();
    expect(api.config.numberingPuts).toEqual([{ prefix: "IC", width: 6, next: 4712 }]);

    const results = await axe.run(document.documentElement, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"] },
      rules: { "color-contrast": { enabled: false } },
    });
    expect(results.violations.map((violation) => violation.id)).toEqual([]);
  });

  it("sends number 1 when someone accepts it: nobody had chosen it", async () => {
    const api = fakeApi();
    const { user, panel } = await openPanel(api);
    await user.click(panel.getByRole("button", { name: "Save the numbers" }));
    expect(await panel.findByText("The numbers are saved.")).toBeTruthy();
    expect(api.config.numberingPuts).toEqual([{ prefix: "", width: 0, next: 1 }]);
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
    expect(panel.getByText(/has more digits than that/)).toBeTruthy();
    const save = panel.getByRole("button", { name: "Save the numbers" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
  });

  it("is for administrators: a viewer changes no partner", async () => {
    await openPanel(fakeApi(), "viewer");
    expect(screen.queryByRole("region", { name: NAME })).toBeNull();
  });

  /** A flow of test ready to promote, and its partner in production, if any, numbered so. */
  function promotable(
    api: Pick<ReturnType<typeof fakeApi>, "config">,
    state: "unset" | "set" | "used" | undefined,
  ) {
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
  }
  async function openPromotion(api: Pick<ReturnType<typeof fakeApi>, "add" | "fetch">) {
    const history = createMemoryHistory({ initialEntries: ["/flows/10/promotion"] });
    render(<App baseUrl="/api" fetch={api.fetch} history={history} language="en" />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("API token"), api.add("someone", "admin"));
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByRole("table", { name: "Differences between test and production" });
  }
  const READ = "GET /api/environments/production/partners/8/numbering";

  it.each([
    ["production has no such partner yet", undefined, true],
    ["nobody set them there", "unset", true],
    ["someone set them", "set", false],
    ["interchanges left already", "used", false],
  ] as const)("are spoken of before a promotion when %s: %j", async (_why, state, told) => {
    const api = fakeApi();
    promotable(api, state);
    await openPromotion(api);
    const NOTICE = /the interchanges to “Sample Retail” start at number 1/;
    if (told) expect(await screen.findByText(NOTICE)).toBeTruthy();
    else {
      await vi.waitFor(() => expect(api.calls).toContain(READ));
      // Time for the answer to be shown, if it were.
      await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
      expect(screen.queryByText(NOTICE)).toBeNull();
    }
  });

  it("are not passed over before a promotion when they cannot be read", async () => {
    const { fetch, ...api } = fakeApi();
    promotable(api, "unset");
    const failing: typeof fetch = async (input, init) =>
      String(input).endsWith("/partners/8/numbering")
        ? new Response("{}", { status: 500, headers: { "content-type": "application/json" } })
        : fetch(input, init);
    await openPromotion({ ...api, fetch: failing });
    expect(
      await screen.findByText(/could not be read: see the Partners page/, {}, { timeout: 15_000 }),
    ).toBeTruthy();
  }, 20_000);

  it.each([
    ["", 0, "1", "1"],
    ["IC", 6, "4712", "IC004712"],
    ["IC", 6, "004712", "IC004712"],
    ["ABCDEFGH", 6, "1", "ABCDEFGH000001"],
  ])("writes %j, %i digits, number %j as %j", (prefix, width, next, reference) => {
    expect(referenceOf(prefix, width, next)).toEqual({ reference });
  });

  it.each([
    ["ABCDEFGH", 0, "1234567", "length"],
    ["", 3, "1000", "digits"],
    ["", 0, "0", "number"],
    ["", 0, "", "number"],
    ["", 0, "1.5", "number"],
    ["I C", 0, "1", "prefix"],
  ])("makes no reference of %j, %i digits, number %j: %s", (prefix, width, next, problem) => {
    expect(referenceOf(prefix, width, next)).toEqual({ problem: `numbering.problem.${problem}` });
  });
});
