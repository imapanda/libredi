import type { Components } from "@libredi/contracts/api";
import { createMemoryHistory } from "@tanstack/react-router";
import {
  fireEvent,
  getDefaultNormalizer,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { App } from "./App.tsx";
import { messageTypeName, NAMED_MESSAGE_TYPES } from "./features/message-types/names.ts";
import { fr } from "./i18n/fr.ts";
import { READ_AGAIN_MS } from "./recovery.ts";
import { fakeApi } from "./test-api.ts";

function renderApp(api: ReturnType<typeof fakeApi>, path = "/", language: "en" | "fr" = "en") {
  const history = createMemoryHistory({ initialEntries: [path] });
  return render(<App baseUrl="/api" fetch={api.fetch} history={history} language={language} />);
}

async function signIn(token: string, remember = false) {
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("API token"), token);
  if (remember) await user.click(screen.getByLabelText("Stay signed in on this device"));
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  return user;
}

describe("sign-in", () => {
  it("asks for a token first, and refuses an unknown one", async () => {
    const api = fakeApi();
    renderApp(api);
    expect(screen.getByRole("heading", { name: "Sign in" })).toBeTruthy();
    await signIn("libredi_ffffffffffffffff_nope");
    expect((await screen.findByRole("alert")).textContent).toBe(
      "This token is unknown, revoked or expired.",
    );
    expect(screen.getByLabelText("API token").getAttribute("aria-invalid")).toBe("true");
  });

  it("opens the dashboard with a valid token, kept for the tab only by default", async () => {
    const api = fakeApi();
    const token = api.add("ops laptop", "operator");
    renderApp(api);
    await signIn(token);
    expect(await screen.findByRole("heading", { name: "Dashboard" })).toBeTruthy();
    expect(screen.getByText("Signed in with the token “ops laptop” (Operator).")).toBeTruthy();
    expect(await screen.findByText("The API is ready.")).toBeTruthy();
    expect(sessionStorage.getItem("libredi.token")).toBe(token);
    expect(localStorage.getItem("libredi.token")).toBeNull();
  });

  it("keeps the token on the device when asked, and restores the session on the next visit", async () => {
    const api = fakeApi();
    const token = api.add("desk", "viewer");
    const first = renderApp(api);
    await signIn(token, true);
    await screen.findByRole("heading", { name: "Dashboard" });
    const saved = JSON.parse(localStorage.getItem("libredi.token") ?? "{}");
    expect(saved.token).toBe(token);
    // Kept 30 days at most, the token itself never expiring in the fake api.
    expect(Date.parse(saved.expiresAt) - Date.now()).toBeLessThanOrEqual(30 * 24 * 60 * 60 * 1000);
    first.unmount();

    renderApp(api);
    expect(await screen.findByRole("heading", { name: "Dashboard" })).toBeTruthy();
  });

  it("signs out, forgetting the token", async () => {
    const api = fakeApi();
    renderApp(api);
    const user = await signIn(api.add("desk", "viewer"), true);
    await user.click(await screen.findByRole("button", { name: "Sign out" }));
    expect(screen.getByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(localStorage.getItem("libredi.token")).toBeNull();
    expect(sessionStorage.getItem("libredi.token")).toBeNull();
  });

  it("returns to sign-in when the token is revoked meanwhile", async () => {
    const api = fakeApi();
    renderApp(api, "/tokens");
    await signIn(api.add("admin", "admin"));
    await screen.findByRole("table");
    api.revokeAll();
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Name"), "x");
    await user.click(screen.getByRole("button", { name: "Create" }));
    expect(await screen.findByText("Your session has ended. Sign in again.")).toBeTruthy();
  });
});

describe("role-aware navigation", () => {
  it("shows a viewer the dashboard and the mappings", async () => {
    const api = fakeApi();
    renderApp(api);
    await signIn(api.add("reader", "viewer"));
    const nav = await screen.findByRole("navigation", { name: "Main" });
    expect(
      within(nav)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["Dashboard", "Messages", "Partners", "Endpoints", "Flows", "Mappings", "Alerts"]);
  });

  it("shows an administrator the API tokens too", async () => {
    const api = fakeApi();
    renderApp(api);
    await signIn(api.add("root", "admin"));
    const nav = await screen.findByRole("navigation", { name: "Main" });
    expect(
      within(nav)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual([
      "Dashboard",
      "Messages",
      "Partners",
      "Endpoints",
      "Flows",
      "Mappings",
      "Alerts",
      "Validate a sample",
      "Audit log",
      "Usage",
      "API tokens",
    ]);
  });

  it("tells a non-administrator who opens /tokens directly that it is not for them", async () => {
    const api = fakeApi();
    renderApp(api, "/tokens");
    await signIn(api.add("ops", "operator"));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Only administrators manage API tokens.",
    );
    expect(api.calls).not.toContain("GET /api/tokens");
  });

  it("marks the current page in the navigation", async () => {
    const api = fakeApi();
    renderApp(api, "/tokens");
    await signIn(api.add("root", "admin"));
    const current = await screen.findByRole("link", { name: "API tokens" });
    expect(current.getAttribute("aria-current")).toBe("page");
  });

  it("answers an unknown address with a page that leads back", async () => {
    const api = fakeApi();
    renderApp(api, "/nowhere");
    await signIn(api.add("reader", "viewer"));
    expect(await screen.findByText("This page does not exist.")).toBeTruthy();
  });
});

describe("API tokens page", () => {
  it("lists, creates (showing the secret once) and revokes tokens", async () => {
    const api = fakeApi();
    renderApp(api, "/tokens");
    const user = await signIn(api.add("root", "admin"));
    const table = await screen.findByRole("table");
    expect(within(table).getByRole("rowheader", { name: "root" })).toBeTruthy();

    await user.type(screen.getByLabelText("Name"), "erp import");
    await user.selectOptions(screen.getByLabelText("Role"), "operator");
    await user.click(screen.getByRole("button", { name: "Create" }));
    const secret = (await screen.findByRole("textbox", {
      name: "Token created",
    })) as HTMLInputElement;
    expect(secret.value).toMatch(/^libredi_\w{16}_s{43}$/);
    expect(
      await within(screen.getByRole("table")).findByRole("rowheader", { name: "erp import" }),
    ).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "I have copied it" }));
    expect(screen.queryByRole("textbox", { name: "Token created" })).toBeNull();

    vi.spyOn(globalThis, "confirm").mockReturnValue(true);
    await user.click(screen.getByRole("button", { name: "Revoke the token “erp import”" }));
    await waitFor(() => expect(api.calls).toContain("DELETE /api/tokens/0000000000000002"));
    const row = (await screen.findAllByRole("row")).find((r) =>
      r.textContent?.includes("erp import"),
    );
    await waitFor(() => expect(row?.textContent).toContain("Revoked"));
  });

  it("makes a token for an AI assistant when the box is ticked, and says which ones are", async () => {
    const api = fakeApi();
    renderApp(api, "/tokens");
    const user = await signIn(api.add("root", "admin"));
    await screen.findByRole("table");
    const box = () => screen.getByLabelText("For an AI assistant") as HTMLInputElement;
    const hint = document.getElementById(box().getAttribute("aria-describedby") ?? "");
    expect(hint?.textContent).toMatch(/promotes nothing/);
    const create = async (name: string) => {
      await user.type(screen.getByLabelText("Name"), name);
      await user.click(screen.getByRole("button", { name: "Create" }));
      const header = await within(screen.getByRole("table")).findByRole("rowheader", { name });
      return header.closest("tr")?.textContent;
    };
    await user.click(box());
    expect(await create("helper")).toContain("Read-only, assistant");
    // Asked for each time.
    expect(box().checked).toBe(false);
    expect(await create("reader")).not.toContain("assistant");
  });

  it("says why a revoke is refused, with the api's reason (#585)", async () => {
    const api = fakeApi();
    renderApp(api, "/tokens");
    const user = await signIn(api.add("root", "admin"));
    await screen.findByRole("table");
    vi.spyOn(globalThis, "confirm").mockReturnValue(true);
    await user.click(screen.getByRole("button", { name: "Revoke the token “root”" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The token could not be revoked.");
    expect(alert.textContent).toContain("This is the last active admin token");
    const row = within(screen.getByRole("table")).getByRole("rowheader", { name: "root" });
    expect(row.closest("tr")?.textContent).toContain("Active");
  });

  it("shows the environments of each token and gives test only unless production is ticked (#274)", async () => {
    const api = fakeApi();
    renderApp(api, "/tokens");
    const user = await signIn(api.add("root", "admin"));
    const table = await screen.findByRole("table");
    const root = within(table).getByRole("rowheader", { name: "root" }).closest("tr");
    expect(root?.textContent).toContain("Test, Production");

    const environments = screen.getByRole("group", { name: "Environments" });
    expect((within(environments).getByLabelText("Test") as HTMLInputElement).checked).toBe(true);
    expect((within(environments).getByLabelText("Production") as HTMLInputElement).checked).toBe(
      false,
    );
    await user.type(screen.getByLabelText("Name"), "test robot");
    await user.click(screen.getByRole("button", { name: "Create" }));
    await screen.findByRole("textbox", { name: "Token created" });
    await user.click(screen.getByRole("button", { name: "I have copied it" }));
    const robot = (await within(table).findByRole("rowheader", { name: "test robot" })).closest(
      "tr",
    );
    expect(robot?.textContent).toContain("Test");
    expect(robot?.textContent).not.toContain("Production");

    await user.type(screen.getByLabelText("Name"), "promoter");
    await user.click(within(environments).getByLabelText("Production"));
    await user.click(within(environments).getByLabelText("Test"));
    await user.click(within(environments).getByLabelText("Production"));
    expect(screen.getByText("Choose at least one environment.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Create" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("offers an admin of test alone no production to give", async () => {
    const api = fakeApi();
    renderApp(api, "/tokens");
    await signIn(api.add("test admin", "admin", ["test"]));
    const environments = await screen.findByRole("group", { name: "Environments" });
    expect(within(environments).queryByLabelText("Production")).toBeNull();
  });
});

describe("environments of the token (#274)", () => {
  it("offers only the token's environments, and starts on one of them", async () => {
    const api = fakeApi();
    renderApp(api, "/alerts");
    const user = await signIn(api.add("reader", "viewer", ["test"]));
    // The alerts page prefers production; this token has test only.
    await screen.findByRole("region", { name: "Where the alerts are set" });
    const select = screen.getByLabelText("Environment") as HTMLSelectElement;
    expect([...select.options].map((option) => option.value)).toEqual(["test"]);
    await waitFor(() =>
      expect(api.calls.some((call) => call.includes("/environments/test/alerts"))).toBe(true),
    );
    await user.click(screen.getByRole("link", { name: "Messages" }));
    const messages = (await screen.findByLabelText("Environment")) as HTMLSelectElement;
    expect([...messages.options].map((option) => option.value)).toEqual(["test"]);
    expect(api.calls.some((call) => call.includes("production"))).toBe(false);
  });
});

describe("languages", () => {
  it("switches to French, and remembers it", async () => {
    const api = fakeApi();
    const token = api.add("bureau", "viewer");
    const first = render(<App baseUrl="/api" fetch={api.fetch} history={createMemoryHistory()} />);
    const user = await signIn(token, true);
    await user.selectOptions(await screen.findByLabelText("Language"), "fr");
    expect(await screen.findByRole("heading", { name: fr["dashboard.title"] })).toBeTruthy();
    expect(document.documentElement.lang).toBe("fr");
    first.unmount();

    render(<App baseUrl="/api" fetch={api.fetch} history={createMemoryHistory()} />);
    expect(await screen.findByRole("heading", { name: fr["dashboard.title"] })).toBeTruthy();
    expect(screen.getByRole("button", { name: fr["nav.signOut"] })).toBeTruthy();
  });

  it("shows the status of the service in French", async () => {
    const api = fakeApi();
    api.setReady(false);
    renderApp(api, "/", "fr");
    await userEvent
      .setup()
      .type(screen.getByLabelText(fr["login.token"]), api.add("bureau", "viewer"));
    await userEvent.setup().click(screen.getByRole("button", { name: fr["login.submit"] }));
    expect(
      await screen.findByText(
        fr["dashboard.notReady"].replace("{checks}", fr["dashboard.check.database"]),
        {
          // Keep the non-breaking space before the colon as it is.
          normalizer: getDefaultNormalizer({ collapseWhitespace: false }),
        },
      ),
    ).toBeTruthy();
  });
});

describe("theme", () => {
  it("applies and remembers a dark theme", async () => {
    const api = fakeApi();
    renderApp(api);
    const user = await signIn(api.add("reader", "viewer"));
    await user.selectOptions(await screen.findByLabelText("Theme"), "dark");
    expect(document.documentElement.dataset["theme"]).toBe("dark");
    expect(localStorage.getItem("libredi.theme")).toBe("dark");
    await user.selectOptions(screen.getByLabelText("Theme"), "system");
    expect(document.documentElement.dataset["theme"]).toBeUndefined();
  });
});

describe("between sessions", () => {
  it("lets the language be chosen on the sign-in page", async () => {
    renderApp(fakeApi());
    await userEvent.setup().selectOptions(screen.getByLabelText("Language"), "fr");
    expect(screen.getByRole("heading", { name: fr["login.title"] })).toBeTruthy();
  });

  it("forgets what the previous token fetched", async () => {
    const api = fakeApi();
    renderApp(api, "/tokens");
    const user = await signIn(api.add("root", "admin"));
    await screen.findByRole("table");
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    const viewer = api.add("reader", "viewer");
    await signIn(viewer);
    expect(await screen.findByText("Only administrators manage API tokens.")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });
});

describe("remembered sessions", () => {
  it("forgets a remembered token once it has expired", () => {
    const api = fakeApi();
    const token = api.add("desk", "viewer");
    localStorage.setItem(
      "libredi.token",
      JSON.stringify({ token, expiresAt: new Date(Date.now() - 1000).toISOString() }),
    );
    renderApp(api);
    expect(screen.getByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(localStorage.getItem("libredi.token")).toBeNull();
  });

  it("explains the risk next to the remember box", () => {
    renderApp(fakeApi());
    const box = screen.getByLabelText("Stay signed in on this device");
    const hint = document.getElementById(box.getAttribute("aria-describedby") ?? "");
    expect(hint?.textContent).toMatch(/device that is yours/);
  });

  it("keeps the session when the api cannot be reached, and offers to try again", async () => {
    const api = fakeApi();
    const token = api.add("desk", "viewer");
    sessionStorage.setItem("libredi.token", token);
    api.setOffline(true);
    renderApp(api);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "The API cannot be reached. You are still signed in.",
    );
    expect(sessionStorage.getItem("libredi.token")).toBe(token);
    api.setOffline(false);
    await userEvent.setup().click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "Dashboard" })).toBeTruthy();
  });

  it("signs itself in once the api is back, without a click", async () => {
    const api = fakeApi();
    sessionStorage.setItem("libredi.token", api.add("desk", "viewer"));
    api.setOffline(true);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      renderApp(api);
      await screen.findByRole("alert");
      // Still down at the first try: it tries again after that one too.
      await vi.advanceTimersByTimeAsync(READ_AGAIN_MS + 100);
      await screen.findByRole("alert");
      api.setOffline(false);
      await vi.advanceTimersByTimeAsync(READ_AGAIN_MS + 100);
      expect(await screen.findByRole("heading", { name: "Dashboard" })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a page whose api goes down", () => {
  it("says so, then shows its data by itself once the api is back", async () => {
    const api = fakeApi();
    sessionStorage.setItem("libredi.token", api.add("root", "admin"));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      renderApp(api, "/");
      await screen.findByRole("heading", { name: "Dashboard" });
      api.setOffline(true);
      fireEvent.click(screen.getByRole("link", { name: "API tokens" }));
      // Two more tries, a second then two apart, before the page says that it cannot.
      await vi.advanceTimersByTimeAsync(4_000);
      await screen.findByRole("alert");
      expect(screen.queryByRole("table")).toBeNull();
      api.setOffline(false);
      await vi.advanceTimersByTimeAsync(READ_AGAIN_MS + 100);
      expect(await screen.findByRole("table")).toBeTruthy();
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("page titles and focus", () => {
  it("names each page in the document title and moves the focus to its heading", async () => {
    const api = fakeApi();
    renderApp(api);
    expect(document.title).toBe("Sign in – Libredi");
    const user = await signIn(api.add("root", "admin"));
    const dashboard = await screen.findByRole("heading", { name: "Dashboard", level: 1 });
    expect(document.title).toBe("Dashboard – Libredi");
    expect(document.activeElement).toBe(dashboard);

    await user.click(screen.getByRole("link", { name: "API tokens" }));
    const tokens = await screen.findByRole("heading", { name: "API tokens", level: 1 });
    expect(document.title).toBe("API tokens – Libredi");
    expect(document.activeElement).toBe(tokens);

    await user.selectOptions(screen.getByLabelText("Language"), "fr");
    await waitFor(() => expect(document.title).toBe(`${fr["tokens.title"]} – Libredi`));
  });

  it("moves the focus to a created secret, announces it politely and copies it", async () => {
    const api = fakeApi();
    renderApp(api, "/tokens");
    const user = await signIn(api.add("root", "admin"));
    await screen.findByRole("table");
    await user.type(screen.getByLabelText("Name"), "erp import");
    await user.click(screen.getByRole("button", { name: "Create" }));
    const heading = await screen.findByRole("heading", { name: "Token created" });
    expect(document.activeElement).toBe(heading);
    const live = document.querySelector('[aria-live="polite"]');
    expect(live?.textContent).toBe(
      "Token “erp import” created. Copy it now: it will not be shown again.",
    );

    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await user.click(screen.getByRole("button", { name: "Copy the token" }));
    expect(writeText).toHaveBeenCalledWith(expect.stringMatching(/^libredi_/));
    expect(await screen.findByText("The token is copied to the clipboard.")).toBeTruthy();
  });
});

describe("messages page", () => {
  it("lists the messages of the test environment, newest first, and loads more", async () => {
    const api = fakeApi();
    for (let n = 0; n < 60; n++) api.addMessage();
    renderApp(api, "/messages");
    const user = await signIn(api.add("reader", "viewer"));
    expect(await screen.findByText("Messages shown: 50.")).toBeTruthy();
    const rows = within(screen.getByRole("table")).getAllByRole("row");
    expect(rows[1]?.textContent).toContain("file-60.edi");
    await user.click(screen.getByRole("button", { name: "Show more" }));
    expect(await screen.findByText("Messages shown: 60.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  });

  it("filters on state and environment", async () => {
    const api = fakeApi();
    api.addMessage({ fileName: "ok.edi" });
    api.addMessage({ fileName: "again.edi", state: "duplicate" });
    api.addMessage({ fileName: "prod.edi", environment: "production" });
    renderApp(api, "/messages");
    const user = await signIn(api.add("reader", "viewer"));
    await screen.findByText("Messages shown: 2.");

    await user.selectOptions(screen.getByLabelText("State"), "duplicate");
    await user.click(screen.getByRole("button", { name: "Show" }));
    expect(await screen.findByText("Messages shown: 1.")).toBeTruthy();
    expect(screen.getByRole("rowheader", { name: "again.edi" })).toBeTruthy();
    expect(within(screen.getByRole("table")).getByText("Duplicate")).toBeTruthy();

    await user.selectOptions(screen.getByLabelText("State"), "");
    await user.selectOptions(screen.getByLabelText("Environment"), "production");
    await user.click(screen.getByRole("button", { name: "Show" }));
    expect(await screen.findByRole("rowheader", { name: "prod.edi" })).toBeTruthy();
    expect(api.calls.some((call) => call.includes("environment=production"))).toBe(true);
  });

  it("says so when no message matches", async () => {
    const api = fakeApi();
    renderApp(api, "/messages");
    await signIn(api.add("reader", "viewer"));
    expect(await screen.findByText("No message matches these filters.")).toBeTruthy();
  });
});

describe("configuration screens", () => {
  it("lets an administrator create a partner with a checked GLN, and change it", async () => {
    const api = fakeApi();
    renderApp(api, "/partners");
    const user = await signIn(api.add("root", "admin"));
    expect(await screen.findByText("No partner yet.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "New partner" }));
    await user.type(screen.getByLabelText("Name"), "Retailer");
    await user.click(screen.getByRole("button", { name: "Add an identifier" }));
    await user.type(screen.getByLabelText("Value"), "123");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByRole("alert")).textContent).toBe("A GLN has 13 digits.");
    await user.clear(screen.getByLabelText("Value"));
    await user.type(screen.getByLabelText("Value"), "3012345678901");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("rowheader", { name: "Retailer" })).toBeTruthy();
    expect(api.config.partners[0]?.identifiers).toEqual([
      { scheme: "gln", qualifier: "14", value: "3012345678901" },
    ]);

    await user.click(screen.getByRole("button", { name: "Change the partner “Retailer”" }));
    await user.click(screen.getByLabelText("Active"));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.config.partners[0]?.active).toBe(false));
  });

  it("shows the partners of one environment, and creates a partner in the one chosen", async () => {
    const api = fakeApi();
    const stamp = { createdAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-01T10:00:00.000Z" };
    api.config.partners.push(
      {
        id: "1",
        environment: "test",
        name: "Test retailer",
        active: true,
        identifiers: [],
        ...stamp,
      },
      {
        id: "2",
        environment: "production",
        name: "Production retailer",
        active: true,
        identifiers: [],
        ...stamp,
      },
    );
    renderApp(api, "/partners");
    const user = await signIn(api.add("root", "admin"));
    expect(await screen.findByRole("rowheader", { name: "Test retailer" })).toBeTruthy();
    expect(screen.queryByRole("rowheader", { name: "Production retailer" })).toBeNull();
    await user.selectOptions(screen.getByLabelText("Environment"), "production");
    expect(await screen.findByRole("rowheader", { name: "Production retailer" })).toBeTruthy();
    expect(screen.queryByRole("rowheader", { name: "Test retailer" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "New partner" }));
    await user.type(screen.getByLabelText("Name"), "Wholesaler");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(api.config.partners.find((p) => p.name === "Wholesaler")?.environment).toBe(
        "production",
      ),
    );
  });

  it("offers an admin of test the partners of test only", async () => {
    const api = fakeApi();
    renderApp(api, "/partners");
    await signIn(api.add("test admin", "admin", ["test"]));
    const select = (await screen.findByLabelText("Environment")) as HTMLSelectElement;
    expect([...select.options].map((option) => option.value)).toEqual(["test"]);
  });

  it("shows a viewer the partners without the forms", async () => {
    const api = fakeApi();
    api.config.partners.push({
      id: "1",
      environment: "test",
      name: "Retailer",
      active: true,
      identifiers: [],
      createdAt: "2026-11-01T10:00:00.000Z",
      updatedAt: "2026-11-01T10:00:00.000Z",
    });
    renderApp(api, "/partners");
    await signIn(api.add("reader", "viewer"));
    expect(await screen.findByRole("rowheader", { name: "Retailer" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "New partner" })).toBeNull();
  });

  it("masks settings named like secrets", async () => {
    const api = fakeApi();
    api.config.endpoints.push({
      id: "1",
      environment: "test",
      partnerId: null,
      name: "erp drop",
      kind: "sftp-folder",
      settings: { folder: "/in", password: "hunter2" },
      enabled: true,
      createdAt: "2026-11-01T10:00:00.000Z",
      updatedAt: "2026-11-01T10:00:00.000Z",
    });
    renderApp(api, "/endpoints");
    await signIn(api.add("root", "admin"));
    expect(await screen.findByText("/in")).toBeTruthy();
    expect(screen.queryByText("hunter2")).toBeNull();
    expect(screen.getByText("(hidden)")).toBeTruthy();
  });

  it("closes the new-endpoint form when the environment changes (#586)", async () => {
    const api = fakeApi();
    api.config.partners.push({
      id: "7",
      environment: "test",
      name: "Retailer (test)",
      active: true,
      identifiers: [],
      createdAt: "2026-11-01T10:00:00.000Z",
      updatedAt: "2026-11-01T10:00:00.000Z",
    });
    renderApp(api, "/endpoints");
    const user = await signIn(api.add("root", "admin"));
    await user.selectOptions(await screen.findByLabelText("Environment"), "test");
    await user.click(await screen.findByRole("button", { name: "New endpoint" }));
    await user.type(screen.getByLabelText("Name"), "retailer sftp");
    await user.selectOptions(await screen.findByLabelText("Partner"), "Retailer (test)");
    // Partners are per environment: the form begun in test does not follow into production.
    await user.selectOptions(screen.getByLabelText("Environment"), "production");
    expect(screen.queryByLabelText("Name")).toBeNull();
    await user.click(screen.getByRole("button", { name: "New endpoint" }));
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("");
    // No partner of test is carried over: the form starts on the ERP.
    expect((screen.getByLabelText("Partner") as HTMLSelectElement).value).toBe("");
    expect(api.calls.filter((call) => call.startsWith("POST"))).toEqual([]);
  });

  it("creates a flow in test, and shows why a promotion is refused", async () => {
    const api = fakeApi();
    api.config.partners.push({
      id: "1",
      environment: "test",
      name: "Retailer",
      active: true,
      identifiers: [],
      createdAt: "2026-11-01T10:00:00.000Z",
      updatedAt: "2026-11-01T10:00:00.000Z",
    });
    api.config.mappings.push({
      id: "7",
      name: "orders in",
      latestVersion: 2,
      createdAt: "2026-11-01T10:00:00.000Z",
    });
    renderApp(api, "/flows");
    const user = await signIn(api.add("root", "admin"));
    await user.click(await screen.findByRole("button", { name: "New flow" }));
    // Nothing reads a flow's validation mode: the form does not ask for it (#704).
    expect(screen.queryByLabelText("Validation")).toBeNull();
    await user.type(screen.getByLabelText("Name"), "broken orders");
    await user.selectOptions(screen.getByLabelText("Partner"), "1");
    await user.selectOptions(screen.getByLabelText("Mapping"), "7");
    expect((screen.getByLabelText("Mapping version") as HTMLInputElement).value).toBe("2");
    await user.click(screen.getByRole("button", { name: "Save" }));
    const row = (await screen.findByRole("rowheader", { name: "broken orders" })).closest("tr");
    // What an ORDERS is, for a person who does not know the code.
    expect(within(row as HTMLElement).getByText("(order)")).toBeTruthy();
    expect(api.config.flows[0]?.mappings).toEqual([{ mappingId: "7", version: 2 }]);

    await user.click(
      screen.getByRole("link", { name: "Review and promote the flow “broken orders”" }),
    );
    expect(
      await screen.findByText("This flow is not in production yet: the promotion creates it."),
    ).toBeTruthy();
    // The checks run at once, and show why the promotion would be refused; the button waits.
    const refusal = await screen.findByText("The promotion would be refused:");
    expect(
      (screen.getByRole("button", { name: "Promote to production" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    const block = refusal.closest("[role=alert]") as HTMLElement;
    expect(
      within(block).getByText("Mapping “orders in”: the fixture “one line” fails."),
    ).toBeTruthy();
    expect(within(block).getByText('number: expected "1", got "2"')).toBeTruthy();
    expect(within(block).getByText(/fields of low confidence to review: number/)).toBeTruthy();
  });

  it("says what the message of a flow is, and suggests the types of the reference flows", async () => {
    const api = fakeApi();
    const flow: Omit<Components["schemas"]["Flow"], "id" | "name" | "messageType"> = {
      environment: "test",
      partnerId: "1",
      direction: "inbound",
      syntax: "edifact",
      messageVersion: "D.96A",
      associationCode: "",
      validation: "strict",
      acknowledgement: "none",
      sourceEndpointId: null,
      destinationEndpointId: null,
      enabled: true,
      settings: {},
      mappings: [],
      createdAt: "2026-11-01T10:00:00.000Z",
      updatedAt: "2026-11-01T10:00:00.000Z",
    };
    api.config.flows.push(
      { ...flow, id: "20", name: "receipts", messageType: "RECADV" },
      { ...flow, id: "21", name: "errors", messageType: "APERAK" },
    );
    renderApp(api, "/flows");
    const user = await signIn(api.add("root", "admin"));
    const message = async (name: string) =>
      (await screen.findByRole("rowheader", { name })).closest("tr")?.cells[2]?.textContent;
    expect(await message("receipts")).toBe("Inbound RECADV D.96A (receiving advice)");
    // A type the console has no name for shows its code alone.
    expect(await message("errors")).toBe("Inbound APERAK D.96A");

    await user.click(await screen.findByRole("button", { name: "New flow" }));
    const field = screen.getByLabelText("Message type") as HTMLInputElement;
    const suggested = [...(field.list?.options ?? [])];
    expect(suggested.map((option) => option.value)).toEqual(
      NAMED_MESSAGE_TYPES.filter((type) => type !== "CONTRL"), // written by the worker, no flow
    );
    expect(suggested.find((option) => option.value === "ORDCHG")?.label).toBe("order change");

    await user.selectOptions(screen.getByLabelText("Language"), "fr");
    expect(await message("receipts")).toContain(`(${messageTypeName("RECADV", "fr")})`);
    expect([...(field.list?.options ?? [])].map((option) => option.label)).toContain(
      messageTypeName("ORDCHG", "fr"),
    );
  });

  it("offers no flow form in production", async () => {
    const api = fakeApi();
    renderApp(api, "/flows");
    const user = await signIn(api.add("root", "admin"));
    await screen.findByRole("button", { name: "New flow" });
    await user.selectOptions(screen.getByLabelText("Environment"), "production");
    expect(
      await screen.findByText("Flows reach production by promotion from test only."),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "New flow" })).toBeNull();
  });
});

describe("alerts", () => {
  it("says where the alerts are set, and offers no form (#548)", async () => {
    const api = fakeApi();
    renderApp(api, "/alerts");
    await signIn(api.add("root", "admin"));
    expect(await screen.findByRole("heading", { name: "Alerts" })).toBeTruthy();
    const where = screen.getByRole("region", { name: "Where the alerts are set" });
    expect(where.textContent).toContain("alerts/alerts.json");
    expect(where.textContent).toContain("docker compose up --detach worker");
    expect(where.textContent).toContain("The console never reads or writes the file.");
    expect(
      within(where).getByRole("link", {
        name: "How to set up the alerts (operations guide, opens in a new tab)",
      }),
    ).toMatchObject({
      href: "https://github.com/imapanda/libredi/blob/main/docs/operations.md#alerts",
      target: "_blank",
    });
    // Nothing saved for production: the worker uses its file.
    const saved = within(where).getByRole("region", { name: "Saved for this environment" });
    expect(
      await within(saved).findByText(
        /^No settings were saved through the API for this environment/,
      ),
    ).toBeTruthy();
    // Nothing saved: a test alert has no channel to go to yet.
    expect(
      (screen.getByRole("button", { name: "Send a test alert" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(api.calls.filter((call) => call.includes("/alert-settings"))).toEqual([
      "GET /api/environments/production/alert-settings",
    ]);
  });

  it("lets an administrator save the settings with the endpoints, then ask a test alert", async () => {
    const api = fakeApi();
    renderApp(api, "/alerts");
    const user = await signIn(api.add("root", "admin"));
    const form = await screen.findByRole("form", {
      name: "Change the settings of this environment",
    });
    await user.click(within(form).getByLabelText("A message failed"));
    await user.clear(within(form).getByLabelText("A message stays in a step for (minutes)"));
    await user.type(within(form).getByLabelText("A message stays in a step for (minutes)"), "30");
    await user.clear(within(form).getByLabelText("Address of the console, which alerts link to"));
    await user.type(
      within(form).getByLabelText("Address of the console, which alerts link to"),
      "https://edi.example.org",
    );
    await user.click(within(form).getByRole("button", { name: "Add an email channel" }));
    await user.type(
      within(form).getByLabelText("Addresses, one per line"),
      "edi-team@example.org, night-desk@example.org",
    );
    await user.click(within(form).getByRole("button", { name: "Add a webhook" }));
    await user.type(within(form).getByLabelText("Webhook URL"), "https://hooks.example.org/edi");
    const endpoints = within(form).getAllByLabelText("Endpoint of the connectors that sends it");
    await user.type(endpoints[0] as HTMLElement, "alerts-mail");
    await user.type(endpoints[1] as HTMLElement, "alerts-hook");
    await user.click(within(form).getByRole("button", { name: "Save" }));

    const notice = await screen.findByText(
      "The alert settings are saved: the worker uses them from its next sweep.",
    );
    // The form starts over with what was saved; the focus goes to the notice.
    await waitFor(() => expect(document.activeElement).toBe(notice));
    expect(api.config.alertUpdates).toEqual([
      {
        failed: false,
        stuckAfterMinutes: 30,
        acknowledgementWithinMinutes: null,
        consoleUrl: "https://edi.example.org",
        channels: [
          {
            type: "email",
            to: ["edi-team@example.org", "night-desk@example.org"],
            endpoint: "alerts-mail",
          },
          { type: "webhook", url: "https://hooks.example.org/edi", endpoint: "alerts-hook" },
        ],
      },
    ]);
    // No secret is asked: the endpoint of the connectors holds it.
    expect(screen.queryByLabelText(/secret/i)).toBeNull();
    const saved = screen.getByRole("region", { name: "Saved for this environment" });
    expect(await within(saved).findByText(/^Saved through the API on /)).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Send a test alert" }));
    expect(
      await screen.findByText(
        "Test alert asked (channels: 2): the worker sends it within a minute.",
      ),
    ).toBeTruthy();
    expect(api.config.alertTests).toEqual(["production"]);

    // The notice belongs to its environment.
    await user.selectOptions(screen.getByLabelText("Environment"), "test");
    await user.selectOptions(screen.getByLabelText("Environment"), "production");
    await screen.findByRole("form", { name: "Change the settings of this environment" });
    expect(screen.queryByText(/^The alert settings are saved/)).toBeNull();
  });

  it("keeps the focus on the channels as they are added and removed", async () => {
    const api = fakeApi();
    renderApp(api, "/alerts");
    const user = await signIn(api.add("root", "admin"));
    const form = await screen.findByRole("form", {
      name: "Change the settings of this environment",
    });
    await user.click(within(form).getByRole("button", { name: "Add an email channel" }));
    // The new channel's first field, not the page.
    expect(document.activeElement).toBe(within(form).getByLabelText("Addresses, one per line"));
    await user.click(within(form).getByRole("button", { name: "Add a webhook" }));
    expect(document.activeElement).toBe(within(form).getByLabelText("Webhook URL"));
    await user.click(within(form).getByRole("button", { name: "Remove channel 2" }));
    // Its button went with it: the focus goes to the button that adds a channel.
    expect(document.activeElement).toBe(
      within(form).getByRole("button", { name: "Add an email channel" }),
    );
  });

  it.each(["viewer", "operator"] as const)("offers no form to a %s", async (role) => {
    const api = fakeApi();
    renderApp(api, "/alerts");
    await signIn(api.add("someone", role));
    await screen.findByText(/^No settings were saved through the API for this environment/);
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Send a test alert" })).toBeNull();
  });

  it("shows the settings saved through the api, which the worker uses, in each environment", async () => {
    const api = fakeApi();
    api.config.alertSettings.set("test", {
      environment: "test",
      failed: false,
      stuckAfterMinutes: 45,
      acknowledgementWithinMinutes: null,
      consoleUrl: "https://edi.example.org",
      channels: [
        {
          type: "email",
          to: ["edi-team@example.org", "night-desk@example.org"],
          endpoint: "alerts-mail",
        },
        { type: "webhook", url: "https://hooks.example.org/edi", endpoint: "alerts-hook" },
      ],
      savedAt: "2030-10-15T08:00:00.000Z",
    });
    renderApp(api, "/alerts");
    const user = await signIn(api.add("reader", "viewer"));
    await screen.findByRole("region", { name: "Saved for this environment" });
    await user.selectOptions(screen.getByLabelText("Environment"), "test");
    const saved = screen.getByRole("region", { name: "Saved for this environment" });
    expect(
      await within(saved).findByText(/^Saved through the API on .*: the worker uses these/),
    ).toBeTruthy();
    const terms = within(saved)
      .getAllByRole("term")
      .map((term) => term.textContent);
    expect(terms).toEqual([
      "A failed message",
      "A message in a step for",
      "No acknowledgement after",
      "Channels",
    ]);
    expect(
      within(saved)
        .getAllByRole("definition")
        .map((definition) => definition.textContent),
    ).toEqual([
      "Does not alert",
      "45 min",
      "Never",
      "Email to edi-team@example.org, night-desk@example.org, through the endpoint alerts-mail",
      "Webhook https://hooks.example.org/edi, through the endpoint alerts-hook",
    ]);
    expect(screen.queryByRole("checkbox")).toBeNull();
  });
});

describe("audit log", () => {
  const entry = (n: number, fields: object = {}) => ({
    id: `01900000-0000-7000-8000-${String(n).padStart(12, "0")}`,
    at: "2026-12-01T03:00:00.000Z",
    tokenId: "0000000000000001",
    tokenName: "root",
    role: "admin" as const,
    via: "console" as const,
    action: "partner.create" as const,
    environment: null,
    targetType: "partner",
    targetId: String(n),
    outcome: "success" as const,
    details: { name: `Partner ${n}` },
    ...fields,
  });

  it("shows administrators who changed what, with the facts of each entry", async () => {
    const api = fakeApi();
    api.config.audit.push(
      entry(1),
      entry(2, {
        action: "flow.promote",
        environment: "test",
        targetType: "flow",
        outcome: "refused",
        details: { failingFixtures: 1, versions: ["m1@2", "m2@1"] },
      }),
      entry(3, {
        via: "mcp",
        tokenName: "assistant",
        role: "viewer",
        action: "mcp.call",
        targetType: "route",
        targetId: "GET /messages",
        details: {
          tool: "list_messages",
          status: 200,
          query: { environment: "production", limit: "20" },
        },
      }),
    );
    renderApp(api, "/audit");
    await signIn(api.add("root", "admin"));
    expect(await screen.findByRole("heading", { name: "Audit log" })).toBeTruthy();
    const rows = await screen.findAllByRole("row");
    // The header row, then the newest entry first.
    expect(within(rows[1] as HTMLElement).getByText("Call through the MCP server")).toBeTruthy();
    expect(within(rows[1] as HTMLElement).getByText("MCP server")).toBeTruthy();
    expect(within(rows[1] as HTMLElement).getByText("query.limit: 20")).toBeTruthy();
    expect(within(rows[2] as HTMLElement).getByText("Refused")).toBeTruthy();
    expect(within(rows[2] as HTMLElement).getByText("versions: m1@2, m2@1")).toBeTruthy();
    expect(within(rows[3] as HTMLElement).getByText("name: Partner 1")).toBeTruthy();
    // The console says so on every call, for the audit log.
    expect(api.clients.every((client) => client === "console" || client === null)).toBe(true);
    expect(api.clients).toContain("console");
  });

  it("filters by action and loads older entries a page at a time", async () => {
    const api = fakeApi();
    for (let n = 1; n <= 60; n++) api.config.audit.push(entry(n));
    api.config.audit.push(entry(61, { action: "token.revoke", targetType: "token" }));
    renderApp(api, "/audit");
    const user = await signIn(api.add("root", "admin"));
    expect(await screen.findByText("Entries shown: 50.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Show more" }));
    expect(await screen.findByText("Entries shown: 61.")).toBeTruthy();

    await user.selectOptions(screen.getByLabelText("Action"), "token.revoke");
    await user.click(screen.getByRole("button", { name: "Show" }));
    expect(await screen.findByText("Entries shown: 1.")).toBeTruthy();
    expect(api.calls.at(-1)).toBe("GET /api/audit?limit=50&action=token.revoke");
  });

  it("is not offered below administrator, and the api refuses it", async () => {
    const api = fakeApi();
    renderApp(api, "/audit");
    await signIn(api.add("reader", "viewer"));
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /The audit log could not be loaded/,
    );
    expect(screen.queryByRole("link", { name: "Audit log" })).toBeNull();
  });
});

describe("message detail", () => {
  it("opens from the list, shows the file segment by segment and links a duplicate to its original", async () => {
    const api = fakeApi();
    const original = api.addMessage({ fileName: "first.edi" }, "UNB+UNOC:3+A+B'UNZ+0+1'");
    api.addMessage(
      { fileName: "again.edi", state: "duplicate", duplicateOf: original },
      "UNB+UNOC:3+A+B'UNZ+0+1'",
    );
    renderApp(api, "/messages");
    const user = await signIn(api.add("reader", "viewer"));
    await user.click(await screen.findByRole("link", { name: "again.edi" }));

    const heading = await screen.findByRole("heading", { name: "again.edi", level: 1 });
    expect(document.activeElement).toBe(heading);
    expect(document.title).toBe("Message – Libredi");
    expect(
      await screen.findByText("Recorded as a duplicate: not processed.", { exact: false }),
    ).toBeTruthy();
    await user.click(screen.getByRole("tab", { name: "File as received" }));
    const table = await screen.findByRole("table", { name: "File as received" });
    // The UNB of this file lacks its mandatory elements, and its interchange holds no message
    // (at its UNZ): the error panel marks both rows.
    await screen.findByText(/^Errors: /);
    expect(
      within(table)
        .getAllByRole("row")
        .map((row) => row.textContent),
    ).toEqual(["SegmentByteText", "1⚠Has a problem0UNB+UNOC:3+A+B'", "2⚠Has a problem15UNZ+0+1'"]);

    await user.click(screen.getByRole("link", { name: original }));
    expect(await screen.findByRole("heading", { name: "first.edi", level: 1 })).toBeTruthy();
  });

  it("downloads the file under its name", async () => {
    const api = fakeApi();
    const id = api.addMessage({ fileName: "orders.edi" }, "UNB'");
    const created: Blob[] = [];
    URL.createObjectURL = vi.fn((blob: Blob) => {
      created.push(blob);
      return "blob:file";
    });
    URL.revokeObjectURL = vi.fn();
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    renderApp(api, `/messages/${id}`);
    const user = await signIn(api.add("reader", "viewer"));
    await user.click(await screen.findByRole("tab", { name: "File as received" }));
    await user.click(await screen.findByRole("button", { name: "Download the file" }));
    expect(click).toHaveBeenCalled();
    expect(await created[0]?.text()).toBe("UNB'");
  });

  it("says so when the message does not exist", async () => {
    const api = fakeApi();
    renderApp(api, "/messages/01900000-0000-7000-8000-000000000999");
    await signIn(api.add("reader", "viewer"));
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /^The message could not be loaded\./,
    );
  });
});

describe("endpoint connection test", () => {
  const endpoint = (id: string, name: string, kind: "sftp-remote" | "sftp-folder" | "as2") => ({
    id,
    environment: "test",
    partnerId: null,
    name,
    kind,
    settings: { host: "sftp.example.com", password: { env: "RETAILER_PASSWORD" } },
    enabled: true,
    createdAt: "2026-11-01T10:00:00.000Z",
    updatedAt: "2026-11-01T10:00:00.000Z",
  });

  it("tests an endpoint step by step, in words and symbols, with writing on request", async () => {
    const api = fakeApi();
    api.config.endpoints.push(
      endpoint("1", "retailer sftp", "sftp-remote"),
      endpoint("2", "partner drop", "sftp-folder"),
      endpoint("3", "partner station", "as2"),
    );
    api.config.endpointTest = {
      ok: false,
      durationMs: 812,
      steps: [
        { step: "dns", ok: true, durationMs: 3 },
        { step: "tcp", ok: true, durationMs: 20 },
        {
          step: "ssh-host-key",
          ok: true,
          durationMs: 40,
          hostKeyFingerprint: "SHA256:abcdef",
        },
        {
          step: "authentication",
          ok: false,
          durationMs: 749,
          code: "AUTHENTICATION_FAILED",
          message: "The server refused the user name or the password.",
        },
      ],
    };
    renderApp(api, "/endpoints");
    const user = await signIn(api.add("ops", "operator"));
    // A secret reference shows as what it is, not as [object Object].
    expect(await screen.findAllByText('{"env":"RETAILER_PASSWORD"}')).toHaveLength(3);
    expect(screen.getAllByText("Not tested from here")).toHaveLength(1); // the AS2 station
    expect(
      screen.getByRole("button", { name: "Test the connection to “partner drop”" }),
    ).toBeTruthy();
    await user.click(
      screen.getByRole("button", { name: "Test the connection to “retailer sftp”" }),
    );

    const heading = await screen.findByRole("heading", {
      name: "Connection test of “retailer sftp”",
    });
    expect(document.activeElement).toBe(heading);
    await user.click(
      screen.getByLabelText(
        "Also check the right to write (a temporary file is created, then removed)",
      ),
    );
    await user.click(screen.getByRole("button", { name: "Run the test" }));
    expect(await screen.findByText("The test failed, in 0.8 s: see the last step.")).toBeTruthy();
    expect(api.config.endpointTests).toEqual(["/environments/test/endpoints/1/test?write=true"]);
    const steps = within(screen.getByRole("list", { name: "Steps of the test" })).getAllByRole(
      "listitem",
    );
    expect(steps.map((step) => step.textContent)).toEqual([
      "✓ Name resolution: passed (3 ms)",
      "✓ Connection (TCP): passed (20 ms)",
      "✓ SSH host key: passed (40 ms)Host key presented: SHA256:abcdef",
      "✗ Authentication: failed (749 ms)The server refused the user name or the password. AUTHENTICATION_FAILED",
    ]);
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(
      screen.queryByRole("heading", { name: "Connection test of “retailer sftp”" }),
    ).toBeNull();
    expect(screen.queryByText(/not whether the partner can log in/)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Test the connection to “partner drop”" }));
    expect(await screen.findByText(/not whether the partner can log in/)).toBeTruthy();
  });

  it("is not offered to a viewer", async () => {
    const api = fakeApi();
    api.config.endpoints.push(endpoint("1", "retailer sftp", "sftp-remote"));
    renderApp(api, "/endpoints");
    await signIn(api.add("reader", "viewer"));
    await screen.findByRole("rowheader", { name: "retailer sftp" });
    expect(screen.queryByRole("columnheader", { name: "Connection" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Test the connection/ })).toBeNull();
  });
});

describe("promotion screen", () => {
  it("shows what the promotion changes in production, then promotes", async () => {
    const api = fakeApi();
    const stamp = { createdAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-01T10:00:00.000Z" };
    api.config.mappings.push({
      id: "7",
      name: "orders in",
      latestVersion: 3,
      createdAt: stamp.createdAt,
    });
    const base = {
      partnerId: "1",
      name: "Orders",
      direction: "inbound" as const,
      syntax: "edifact" as const,
      messageType: "ORDERS",
      messageVersion: "D96A",
      associationCode: "",
      sourceEndpointId: null,
      destinationEndpointId: null,
      acknowledgement: "none" as const,
      settings: {},
      enabled: true,
      ...stamp,
    };
    api.config.flows.push(
      {
        ...base,
        id: "10",
        environment: "test",
        validation: "lenient",
        mappings: [{ mappingId: "7", version: 3 }],
      },
      {
        ...base,
        id: "20",
        environment: "production",
        validation: "strict",
        mappings: [{ mappingId: "7", version: 2 }],
      },
    );
    api.config.versions.set("7@2", {
      fields: {
        number: { expression: "documentNumber", confidence: "high" },
        date: { expression: "issueDate" },
      },
      lookups: { units: { PCE: "EA" } },
    });
    api.config.versions.set("7@3", {
      fields: {
        number: { expression: "documentNumber", confidence: "medium" },
        buyer: { expression: "buyer" },
      },
      lookups: { units: { PCE: "BOX" } },
    });
    // The check and the promotion wait as long as the api allows them (#590), not 10 seconds.
    const timeouts = vi.spyOn(AbortSignal, "timeout");
    renderApp(api, "/flows/10/promotion");
    const user = await signIn(api.add("root", "admin"));
    expect(await screen.findByRole("heading", { name: "Promote “Orders”", level: 1 })).toBeTruthy();
    const fields = await screen.findByRole("table", { name: "Mapping “orders in”" });
    expect(
      within(fields)
        .getAllByRole("row")
        .map((r) => r.textContent),
    ).toEqual([
      "Output fieldChangeProduction nowAfter the promotionConfidence",
      "numberChangeddocumentNumberdocumentNumberhigh → medium",
      "buyerAddedbuyernot stated",
      "dateRemovedissueDatenot stated",
    ]);
    // A table that changes changes what the ERP gets, without a field that does (#688).
    const parts = screen.getByRole("table", {
      name: "Tables, fixtures and the rest of the mapping “orders in”",
    });
    expect(within(parts).getAllByRole("row").at(-1)?.textContent).toBe(
      "Lookup tableunits.PCEChangedEABOX",
    );
    expect(await screen.findByText(/Every fixture passes/)).toBeTruthy();
    expect(screen.getByText("Differences with production: 1.")).toBeTruthy();
    const table = screen.getByRole("table", { name: "Differences between test and production" });
    const row = (field: string) =>
      within(table).getByRole("rowheader", { name: field }).closest("tr");
    expect(row("Mappings")?.textContent).toBe("Mappingsorders in v2orders in v3Changes");
    // Lenient validation never changed anything: it is no difference (#704).
    expect(within(table).queryByRole("rowheader", { name: "Validation" })).toBeNull();
    expect(row("Name")?.textContent).toContain("Same");

    vi.spyOn(globalThis, "confirm").mockReturnValue(true);
    await user.click(screen.getByRole("button", { name: "Promote to production" }));
    expect(await screen.findByText("Promoted: production now uses this flow.")).toBeTruthy();
    expect(api.calls).toContain("POST /api/environments/test/flows/10/promotion");
    // The slow calls (the check, the promotion, then what there is to check now) at 125 s; the
    // others at the client's 10 s.
    const limits = timeouts.mock.calls.map(([ms]) => ms);
    expect(limits.filter((ms) => ms === 125_000).length).toBeGreaterThanOrEqual(2);
    expect(limits.filter((ms) => ms !== 125_000 && ms !== 10_000)).toEqual([]);
    timeouts.mockRestore();
  });

  it("shows what changed when the promotion is not what was reviewed, then promotes that", async () => {
    const api = fakeApi();
    const stamp = { createdAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-01T10:00:00.000Z" };
    const flow = {
      id: "10",
      environment: "test",
      partnerId: "1",
      name: "Orders",
      direction: "inbound" as const,
      syntax: "edifact" as const,
      messageType: "ORDERS",
      messageVersion: "D96A",
      associationCode: "",
      sourceEndpointId: null,
      destinationEndpointId: null,
      validation: "strict" as const,
      acknowledgement: "none" as const,
      settings: {},
      enabled: true,
      mappings: [],
      ...stamp,
    };
    api.config.flows.push(flow);
    vi.spyOn(globalThis, "confirm").mockReturnValue(true);
    renderApp(api, "/flows/10/promotion");
    const user = await signIn(api.add("root", "admin"));
    expect(await screen.findByText(/Every fixture passes/)).toBeTruthy();
    const name = () =>
      within(screen.getByRole("table", { name: "Differences between test and production" }))
        .getByRole("rowheader", { name: "Name" })
        .closest("tr")?.textContent;
    expect(name()).not.toContain("changed");

    // A colleague changes the flow while the page is open, and turns its partner off in production.
    flow.name = "Orders, changed";
    api.config.reviewed = "e".repeat(64);
    api.config.promotionWarnings.push('The partner "Shop" is turned off in production.');
    await user.click(screen.getByRole("button", { name: "Promote to production" }));
    expect(await screen.findByText("The flow could not be promoted.")).toBeTruthy();
    expect(api.config.flows).toHaveLength(1);
    // The page shows the change before it offers the promotion again.
    await waitFor(() => expect(name()).toContain("Orders, changed"));
    const button = () =>
      screen.getByRole("button", { name: "Promote to production" }) as HTMLButtonElement;
    await waitFor(() => expect(button().disabled).toBe(false));
    expect(screen.getByText("To check before you promote:")).toBeTruthy();
    expect(screen.getByText('The partner "Shop" is turned off in production.')).toBeTruthy();
    await user.click(button());
    expect(await screen.findByText("Promoted: production now uses this flow.")).toBeTruthy();
  });

  it("lets a viewer see the differences, without the promote button", async () => {
    const api = fakeApi();
    const stamp = { createdAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-01T10:00:00.000Z" };
    api.config.flows.push({
      id: "10",
      environment: "test",
      partnerId: "1",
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
    renderApp(api, "/flows/10/promotion");
    await signIn(api.add("reader", "viewer"));
    expect(
      await screen.findByRole("table", { name: "Differences between test and production" }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Promote to production" })).toBeNull();
  });
});

describe("validate a sample (#141)", () => {
  const report = {
    valid: false,
    complete: true,
    issueCount: 1,
    errorCount: 1,
    warningCount: 0,
    messageCount: 1,
    interchangeCount: 1,
    registries: ["Z.00A (ZZ)"],
    overrides: ["retailer"],
    issues: [
      {
        code: "UNKNOWN_CODE",
        severity: "error" as const,
        layer: "code" as const,
        message: "The code AG is not in the code list of data element 3035.",
        hint: "Use a code of the list.",
        expected: null,
        found: "AG",
        segment: 4,
        tag: "XPT",
        element: 1,
        component: null,
        line: 6,
        column: 5,
        offset: 80,
      },
    ],
  };

  it("validates a file with a partner's overrides, and explains the problems", async () => {
    const api = fakeApi();
    api.config.sampleLibrary = {
      registries: ["Z.00A (ZZ)"],
      overrides: [{ name: "retailer", directory: "Z.00A (ZZ)", description: null }],
    };
    api.config.sampleReport = report;
    renderApp(api, "/samples");
    const user = await signIn(api.add("ops", "operator"));
    expect(
      await screen.findByRole("heading", { name: "Validate a sample", level: 1 }),
    ).toBeTruthy();
    expect(
      await screen.findByText("Messages are checked against the directories Z.00A (ZZ)."),
    ).toBeTruthy();
    await user.upload(
      screen.getByLabelText("File to validate"),
      new File(["UNB+UNOA:4+A+B'"], "orders.edi", { type: "application/octet-stream" }),
    );
    await user.selectOptions(screen.getByLabelText("Partner overrides"), "retailer");
    await user.click(screen.getByRole("button", { name: "Validate" }));

    expect(
      await screen.findByText(
        /“orders\.edi” is not valid \(messages: 1\): see the problems below\./,
      ),
    ).toBeTruthy();
    expect(api.config.samples).toEqual([
      { content: btoa("UNB+UNOA:4+A+B'"), overrides: ["retailer"] },
    ]);
    const panel = screen.getByRole("region", { name: "Problems" });
    expect(within(panel).getByText("Line 6, column 5, segment XPT")).toBeTruthy();
    expect(within(panel).getByText("AG")).toBeTruthy();
    expect(
      within(panel).getByText(
        "Checked by Libredi against the directories Z.00A (ZZ), with the overrides retailer.",
      ),
    ).toBeTruthy();
  });

  it("refuses a file over 1 MiB before sending it, and is not offered to a viewer", async () => {
    const api = fakeApi();
    renderApp(api, "/samples");
    const user = await signIn(api.add("ops", "operator"));
    await screen.findByText(/No registry is configured/);
    await user.upload(
      screen.getByLabelText("File to validate"),
      new File([new Uint8Array(1024 * 1024 + 1)], "big.edi"),
    );
    await user.click(screen.getByRole("button", { name: "Validate" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "This file is larger than 1 MiB: validate a shorter sample.",
    );
    expect(api.config.samples).toEqual([]);
  });

  it("is not in the navigation of a viewer", async () => {
    const api = fakeApi();
    renderApp(api);
    await signIn(api.add("reader", "viewer"));
    const nav = await screen.findByRole("navigation", { name: "Main" });
    expect(within(nav).queryByRole("link", { name: "Validate a sample" })).toBeNull();
  });
});

describe("promotion without production (#274)", () => {
  it("explains that a token without production cannot promote, and calls nothing of production", async () => {
    const api = fakeApi();
    renderApp(api, "/flows/10/promotion");
    await signIn(api.add("test admin", "admin", ["test"]));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Your token does not have the production environment: an administrator with production promotes the flow.",
    );
    expect(screen.queryByRole("button", { name: "Promote to production" })).toBeNull();
    expect(api.calls.some((call) => call.includes("production"))).toBe(false);
  });
});

describe("usage (#177)", () => {
  it("shows the counters of a period, with the cost of 1,000 messages", async () => {
    const api = fakeApi();
    const zero = { duplicates: 0, delivered: 0, failed: 0, translations: 0 };
    api.config.usage = [
      {
        ...zero,
        day: "2026-11-30",
        environment: "production",
        direction: "inbound",
        received: 4,
        archivedBytes: 2_000_000,
        translationMs: 800,
      },
      {
        ...zero,
        day: "2026-12-01",
        environment: "test",
        direction: "outbound",
        received: 1,
        archivedBytes: 500_000,
        translationMs: 200,
      },
    ];
    renderApp(api, "/usage");
    const user = await signIn(api.add("root", "admin"));
    expect(await screen.findByRole("heading", { name: "Usage", level: 1 })).toBeTruthy();
    expect(
      await screen.findByText(
        "For 1,000 messages received: 500 MB archived, 200 sec of translation.",
      ),
    ).toBeTruthy();
    const table = screen.getByRole("table", { name: "Usage" });
    const rows = within(table).getAllByRole("row");
    expect(rows.map((row) => row.textContent)).toEqual([
      "DayEnvironmentDirectionReceivedDuplicatesDeliveredFailedArchivedTranslation",
      "Nov 30, 2026ProductionInbound40002 MB0.8 sec",
      "Dec 1, 2026TestOutbound10000.5 MB0.2 sec",
      "Total50002.5 MB1 sec",
    ]);
    await user.clear(screen.getByLabelText("From"));
    await user.type(screen.getByLabelText("From"), "2026-11-01");
    await user.clear(screen.getByLabelText("To (included)"));
    await user.type(screen.getByLabelText("To (included)"), "2026-11-30");
    await user.click(screen.getByRole("button", { name: "Show" }));
    await waitFor(() =>
      expect(api.calls).toContain("GET /api/usage?from=2026-11-01&to=2026-11-30"),
    );
  });
});
