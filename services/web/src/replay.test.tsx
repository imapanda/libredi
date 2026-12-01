import { createMemoryHistory } from "@tanstack/react-router";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import axe from "axe-core";
import { describe, expect, it } from "vitest";
import { App } from "./App.tsx";
import { fakeApi } from "./test-api.ts";

function setup(fields: Parameters<ReturnType<typeof fakeApi>["addMessage"]>[0], role = "operator") {
  const api = fakeApi();
  api.config.mappings.push({
    id: "7",
    name: "orders in",
    latestVersion: 2,
    createdAt: "2026-11-01T10:00:00.000Z",
  });
  const id = api.addMessage({ fileName: "orders.edi", ...fields }, "UNB+UNOC:3+A+B'UNZ+0+1'");
  const history = createMemoryHistory({ initialEntries: [`/messages/${id}`] });
  render(<App baseUrl="/api" fetch={api.fetch} history={history} language="en" />);
  const user = userEvent.setup();
  return { api, id, user, token: api.add("someone", role as "operator") };
}

async function signIn(user: ReturnType<typeof userEvent.setup>, token: string) {
  await user.type(screen.getByLabelText("API token"), token);
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  await screen.findByRole("heading", { level: 1, name: "orders.edi" });
}

describe("replaying a failed message from its page", () => {
  it("replays it with the version chosen, once, and links the new message to it", async () => {
    const { api, id, user, token } = setup({ state: "failed" });
    await signIn(user, token);
    const panel = await screen.findByRole("region", { name: "Replay" });
    expect(panel).toBeTruthy();
    await user.selectOptions(await screen.findByLabelText("Mapping"), "7");
    expect((screen.getByLabelText("Mapping version") as HTMLInputElement).value).toBe("2");
    await user.clear(screen.getByLabelText("Mapping version"));
    await user.type(screen.getByLabelText("Mapping version"), "1");
    await user.type(screen.getByLabelText("Why (optional)"), "mapping fixed");
    await user.click(screen.getByRole("button", { name: "Replay in test" }));

    const status = await screen.findByText("Replayed as a new message:");
    expect(api.replays).toEqual([
      {
        id,
        key: expect.stringMatching(/^replay-/),
        body: { mappings: [{ mappingId: "7", version: 1 }], reason: "mapping fixed" },
      },
    ]);
    const results = await axe.run(document.documentElement, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"] },
      rules: { "color-contrast": { enabled: false } },
    });
    expect(results.violations.map((violation) => violation.id)).toEqual([]);

    // The new message says what it replays.
    await user.click(status.parentElement?.querySelector("a") as HTMLAnchorElement);
    expect(await screen.findByText("Replay of")).toBeTruthy();
    expect(screen.getByRole("link", { name: id })).toBeTruthy();
  });

  it("is offered on a failed message of test only, and to operators only", async () => {
    const delivered = setup({ state: "delivered" });
    await signIn(delivered.user, delivered.token);
    expect(screen.queryByRole("region", { name: "Replay" })).toBeNull();
  });

  it("says that production waits for a decision", async () => {
    const production = setup({ state: "failed", environment: "production" });
    await signIn(production.user, production.token);
    expect(
      await screen.findByText(/in a test environment only, until replay in production/),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Replay in test" })).toBeNull();
  });

  it("is not offered to a viewer", async () => {
    const viewer = setup({ state: "failed" }, "viewer");
    await signIn(viewer.user, viewer.token);
    expect(screen.queryByRole("region", { name: "Replay" })).toBeNull();
  });
});
