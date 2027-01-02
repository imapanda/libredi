import { createMemoryHistory } from "@tanstack/react-router";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import axe from "axe-core";
import { describe, expect, it } from "vitest";
import { App } from "./App.tsx";
import { fakeApi } from "./test-api.ts";

async function signedIn(api: ReturnType<typeof fakeApi>, page: string) {
  const history = createMemoryHistory({ initialEntries: [page] });
  render(<App baseUrl="/api" fetch={api.fetch} history={history} language="en" />);
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("API token"), api.add("reader", "viewer"));
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  await screen.findByRole("navigation");
  return user;
}

describe("the notice of shadow mode (#806)", () => {
  it("is on every page, for whoever signs in, as messages shown delivered reached nobody", async () => {
    const api = fakeApi();
    api.config.shadow = true;
    const user = await signedIn(api, "/messages");
    const notice = await screen.findByRole("complementary", {
      name: "Shadow mode: nothing is sent.",
    });
    expect(notice.textContent).toContain("reached neither the partner nor the ERP");
    await user.click(screen.getByRole("link", { name: "Partners" }));
    await screen.findByRole("heading", { level: 1, name: "Partners" });
    expect(screen.getByRole("complementary", { name: /^Shadow mode/ })).toBeTruthy();
    const results = await axe.run(document.documentElement, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"] },
      rules: { "color-contrast": { enabled: false } },
    });
    expect(results.violations.map((violation) => violation.id)).toEqual([]);
  });

  it("is not there otherwise", async () => {
    const api = fakeApi();
    await signedIn(api, "/messages");
    await waitFor(() => expect(api.calls).toContain("GET /api/environments"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByRole("complementary")).toBeNull();
  });
});
