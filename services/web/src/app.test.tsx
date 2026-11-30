import { createMemoryHistory } from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { App } from "./App.tsx";
import { fr } from "./i18n/fr.ts";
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
    expect(localStorage.getItem("libredi.token")).toBe(token);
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
  it("shows a viewer the dashboard only", async () => {
    const api = fakeApi();
    renderApp(api);
    await signIn(api.add("reader", "viewer"));
    const nav = await screen.findByRole("navigation", { name: "Main" });
    expect(
      within(nav)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["Dashboard"]);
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
    ).toEqual(["Dashboard", "API tokens"]);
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
      await screen.findByText(fr["dashboard.notReady"].replace("{checks}", "database")),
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
