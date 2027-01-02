import { createMemoryHistory } from "@tanstack/react-router";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, onTestFinished } from "vitest";
import { App } from "./App.tsx";
import { VALID } from "./features/errors/fixtures.ts";
import { LANGUAGES } from "./i18n/i18n.tsx";
import { fakeApi } from "./test-api.ts";

/*
 * What a keyboard needs, as far as jsdom can tell: where the focus lands after a navigation, and
 * that nothing a person must use is taken out of the tab order or put before the others. The
 * order of the tab key and the visible focus are looked at by a person (docs/accessibility.md).
 */

const t = LANGUAGES.en;

async function open(path: string, role: "viewer" | "operator", prepare?: (id: string) => void) {
  const api = fakeApi();
  api.config.mappings.push({
    id: "7",
    name: "orders in",
    latestVersion: 2,
    createdAt: "2026-11-01T10:00:00.000Z",
  });
  const id = api.addMessage({ fileName: "failed.edi", state: "failed" }, VALID);
  prepare?.(id);
  const history = createMemoryHistory({ initialEntries: [path.replace(":id", id)] });
  render(<App baseUrl="/api" fetch={api.fetch} history={history} language="en" />);
  const user = userEvent.setup();
  await user.type(screen.getByLabelText(t["login.token"]), api.add("someone", role));
  await user.click(screen.getByRole("button", { name: t["login.submit"] }));
  return { api, id, user };
}

const INTERACTIVE = "a[href], button, input, select, textarea, summary, [role='tab'], [tabindex]";

/** What breaks the keyboard: a positive tabindex, or a control taken out of the tab order. */
function problems(root: ParentNode): string[] {
  const found: string[] = [];
  for (const element of root.querySelectorAll<HTMLElement>(INTERACTIVE)) {
    const name = `${element.tagName.toLowerCase()} "${(element.getAttribute("aria-label") ?? element.textContent ?? "").trim().slice(0, 40)}"`;
    const tabindex = element.getAttribute("tabindex");
    if (tabindex !== null && Number(tabindex) > 0) found.push(`${name}: positive tabindex`);
    if (tabindex !== "-1") continue;
    const target =
      element.matches(
        "h1, h2, h3, main, tr, th, [role='tab'], [role='tabpanel'], [role='status'], [role='status'] *",
      ) || element.classList.contains("bulk-result");
    // A roving tab, a row the links of the error panel lead to, a heading, a status or a region that takes
    // the focus by script: reachable by a link or by arrows, not by Tab, on purpose.
    if (!target) found.push(`${name}: out of the tab order`);
  }
  return found;
}

describe("the focus after a navigation", () => {
  it.each([
    ["Messages", t["nav.messages"]],
    ["Partners", t["nav.partners"]],
    ["Mappings", t["nav.mappings"]],
  ])("is on the heading of %s", async (_label, name) => {
    const { user } = await open("/", "viewer");
    await screen.findByRole("heading", { level: 1, name: t["nav.dashboard"] });
    await user.click(screen.getByRole("link", { name }));
    const heading = await screen.findByRole("heading", { level: 1, name });
    await waitFor(() => expect(document.activeElement).toBe(heading));
  });
});

describe("the focus when the browser loads a page", () => {
  it("stays at the top, where the skip link is, until someone uses the page", async () => {
    const api = fakeApi();
    sessionStorage.setItem("libredi.token", api.add("reader", "viewer"));
    const activation = { hasBeenActive: false, isActive: false };
    Object.defineProperty(navigator, "userActivation", { value: activation, configurable: true });
    onTestFinished(() => {
      Reflect.deleteProperty(navigator, "userActivation");
    });
    const history = createMemoryHistory({ initialEntries: ["/partners"] });
    render(<App baseUrl="/api" fetch={api.fetch} history={history} language="en" />);
    await screen.findByRole("heading", { level: 1, name: "Partners" });
    expect(document.activeElement).toBe(document.body);

    activation.hasBeenActive = true;
    await userEvent.setup().click(screen.getByRole("link", { name: "Messages" }));
    const heading = await screen.findByRole("heading", { level: 1, name: "Messages" });
    await waitFor(() => expect(document.activeElement).toBe(heading));
  });
});

describe("the reach of the keyboard", () => {
  it("the list of messages, with a message selected: every control is in the tab order", async () => {
    const { user } = await open("/messages", "operator");
    await user.click(await screen.findByRole("checkbox", { name: "Select failed.edi" }));
    await screen.findByRole("region", { name: "Replay the selected messages" });
    const controls = document.querySelectorAll("a[href], button, input, select").length;
    expect(controls).toBeGreaterThan(10);
    expect(problems(document.body)).toEqual([]);
    // Each control takes the focus (a disabled one cannot, and is told by its state).
    for (const control of document.querySelectorAll<HTMLElement>(
      "a[href], button, input, select",
    )) {
      if ((control as HTMLButtonElement).disabled) continue;
      control.focus();
      expect(document.activeElement, control.outerHTML.slice(0, 80)).toBe(control);
    }
  });

  it("the detail of a message, on each tab: every control is in the tab order", async () => {
    const { user } = await open("/messages/:id", "viewer");
    await screen.findByRole("heading", { level: 1, name: "failed.edi" });
    for (const tab of ["What happened", "File as received", "Documents", "Outputs"]) {
      await user.click(screen.getByRole("tab", { name: tab }));
      await screen.findByRole("tabpanel", { name: tab });
      expect(problems(document.body), tab).toEqual([]);
    }
    // One tab only is in the tab order, as the pattern of tabs says.
    const tabs = screen.getAllByRole("tab");
    expect(tabs.filter((tab) => tab.tabIndex === 0)).toHaveLength(1);
    // The panel itself can take the focus: a person who leaves the tabs lands in it.
    expect(screen.getByRole("tabpanel").tabIndex).toBe(0);
  });
});
