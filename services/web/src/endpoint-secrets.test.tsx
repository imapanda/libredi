import { createMemoryHistory } from "@tanstack/react-router";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import axe from "axe-core";
import { describe, expect, it } from "vitest";
import { App } from "./App.tsx";
import { fakeApi } from "./test-api.ts";

const SECRET = "correct horse battery staple";

function setup(role: "viewer" | "operator" | "admin") {
  const api = fakeApi();
  api.config.endpoints.push({
    id: "1",
    environment: "test",
    partnerId: null,
    name: "retailer sftp",
    kind: "sftp-remote",
    settings: { host: "sftp.example.com", password: { stored: "password" } },
    enabled: true,
    createdAt: "2026-11-01T10:00:00.000Z",
    updatedAt: "2026-11-01T10:00:00.000Z",
  });
  const history = createMemoryHistory({ initialEntries: ["/endpoints"] });
  render(<App baseUrl="/api" fetch={api.fetch} history={history} language="en" />);
  return { api, token: api.add("someone", role) };
}

async function openPanel(token: string) {
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("API token"), token);
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  await user.click(
    await screen.findByRole("button", { name: "Sealed secrets of “retailer sftp”" }),
  );
  const panel = await screen.findByRole("region", { name: "Sealed secrets of “retailer sftp”" });
  return { user, panel };
}

async function accessibilityViolations() {
  const results = await axe.run(document.documentElement, {
    runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"] },
    rules: { "color-contrast": { enabled: false } },
  });
  return results.violations.map((violation) => violation.id);
}

describe("the sealed secrets of an endpoint", () => {
  it("lets an administrator store a secret, never shows it, then remove it", async () => {
    const { api, token } = setup("admin");
    const { user, panel } = await openPanel(token);
    expect(await within(panel).findByText("No secret is stored for this endpoint.")).toBeTruthy();

    const value = within(panel).getByLabelText("Secret value") as HTMLInputElement;
    expect(value.type).toBe("password");
    expect(value.autocomplete).toBe("new-password");
    const field = within(panel).getByLabelText("Field name") as HTMLInputElement;
    expect(field.value).toBe("password");
    expect(field.pattern).toBe("[a-z][a-zA-Z0-9\\-]{0,31}");

    await user.type(value, SECRET);
    await user.click(within(panel).getByRole("button", { name: "Seal and save" }));

    expect((await within(panel).findByRole("status")).textContent).toBe(
      "The secret “password” is sealed and saved.",
    );
    expect(api.config.secretPuts).toEqual([
      { path: "/environments/test/endpoints/1/secrets/password", body: { value: SECRET } },
    ]);
    expect(value.value).toBe("");
    expect(document.documentElement.textContent).not.toContain(SECRET);
    const row = (await within(panel).findByRole("rowheader", { name: "password" })).closest("tr");
    expect(within(row as HTMLElement).getByText("test-1")).toBeTruthy();
    expect(await accessibilityViolations()).toEqual([]);

    await user.click(within(panel).getByRole("button", { name: "Remove the secret “password”" }));
    expect(await within(panel).findByText("The secret “password” was removed.")).toBeTruthy();
    expect(await within(panel).findByText("No secret is stored for this endpoint.")).toBeTruthy();
    expect(api.config.secrets.get("test/1")).toEqual([]);
  });

  it("shows a viewer the list, without the form or the remove buttons", async () => {
    const { api, token } = setup("viewer");
    api.config.secrets.set("test/1", [
      { field: "password", keyId: "test-1", updatedAt: "2026-11-02T09:30:00.000Z" },
    ]);
    const { panel } = await openPanel(token);
    expect(await within(panel).findByRole("rowheader", { name: "password" })).toBeTruthy();
    expect(within(panel).getByText("test-1")).toBeTruthy();
    expect(within(panel).queryByLabelText("Secret value")).toBeNull();
    expect(within(panel).queryByRole("button", { name: /Remove/ })).toBeNull();
    expect(within(panel).queryByRole("button", { name: "Seal and save" })).toBeNull();
    expect(await accessibilityViolations()).toEqual([]);
  });

  it("says why when the api has no public sealing key, and keeps no value", async () => {
    const { api, token } = setup("admin");
    api.config.secretsUnavailable = true;
    const { user, panel } = await openPanel(token);
    // The list is retried twice (with a delay) before its error is shown.
    expect((await within(panel).findByRole("alert", {}, { timeout: 6000 })).textContent).toContain(
      "LIBREDI_SEAL_PUBLIC_KEY",
    );
    await user.type(within(panel).getByLabelText("Secret value"), SECRET);
    await user.click(within(panel).getByRole("button", { name: "Seal and save" }));
    const alerts = await within(panel).findAllByText(/The secret could not be saved\./);
    expect(alerts[0]?.textContent).toContain("LIBREDI_SEAL_PUBLIC_KEY");
    expect((within(panel).getByLabelText("Secret value") as HTMLInputElement).value).toBe("");
    expect(document.documentElement.textContent).not.toContain(SECRET);
  }, 15000);
});
