import { createMemoryHistory } from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../App.tsx";
import { fakeApi } from "../../test-api.ts";

const stamp = { createdAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-01T10:00:00.000Z" };

async function open(api: ReturnType<typeof fakeApi>) {
  api.config.partners.push({
    id: "7",
    environment: "test",
    name: "Retailer",
    active: true,
    identifiers: [],
    ...stamp,
  });
  const history = createMemoryHistory({ initialEntries: ["/endpoints"] });
  render(<App baseUrl="/api" fetch={api.fetch} history={history} language="en" />);
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("API token"), api.add("root", "admin"));
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  await screen.findByRole("button", { name: "New endpoint" });
  return user;
}

const endpoint = (fields: object) => ({
  id: "12",
  environment: "test" as const,
  partnerId: "7",
  name: "retailer-sftp",
  kind: "sftp-remote" as const,
  settings: {},
  enabled: true,
  ...stamp,
  ...fields,
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the form of an endpoint (#587)", () => {
  it("creates a remote SFTP server the connectors can read: a port that is a number, a password by reference", async () => {
    const api = fakeApi();
    const user = await open(api);
    await user.click(screen.getByRole("button", { name: "New endpoint" }));
    expect(document.activeElement?.textContent).toBe("New endpoint");
    const form = screen.getByRole("form", { name: "New endpoint" });
    await user.type(within(form).getByLabelText("Name"), "retailer-sftp");
    await user.selectOptions(await within(form).findByLabelText("Partner"), "Retailer");
    expect(
      within(form).getByText(
        "To be tested, its settings still need host, user, password or privateKey, and hostKeyFingerprint or knownHostsFile.",
      ),
    ).toBeTruthy();
    await user.type(within(form).getByLabelText(/^Name or address of the server/), "sftp.test");
    await user.type(within(form).getByLabelText(/^Port/), "2222");
    await user.type(within(form).getByLabelText(/^User name/), "edi");
    await user.type(within(form).getByLabelText(/^Fingerprint/), "SHA256:abc (ED25519)");
    const password = within(form).getByRole("group", { name: /^Password/ });
    await user.selectOptions(
      within(password).getByLabelText("Where the secret is"),
      "Sealed here, with the Secrets button",
    );
    // Named as the setting, to be changed if it has another name.
    const field = within(password).getByLabelText(/^Field of the sealed secret/);
    expect((field as HTMLInputElement).value).toBe("password");
    expect(within(form).queryByText(/^To be tested/)).toBeNull();
    await user.click(within(form).getByRole("button", { name: "Save" }));

    expect(await screen.findByRole("rowheader", { name: "retailer-sftp" })).toBeTruthy();
    expect(api.config.endpoints).toHaveLength(1);
    expect(api.config.endpoints[0]).toMatchObject({
      name: "retailer-sftp",
      kind: "sftp-remote",
      partnerId: "7",
      settings: {
        host: "sftp.test",
        port: 2222,
        user: "edi",
        password: { stored: "password" },
        hostKeyFingerprint: "SHA256:abc (ED25519)",
      },
    });
    // Its secret is not stored yet: the panel that stores it opens, on that field.
    expect(screen.getByText(/store it below/).textContent).toContain("(password)");
    const panel = await screen.findByRole("region", { name: "Sealed secrets of “retailer-sftp”" });
    expect((within(panel).getByLabelText("Field name") as HTMLInputElement).value).toBe("password");
    await waitFor(() =>
      expect(document.activeElement?.textContent).toBe("Sealed secrets of “retailer-sftp”"),
    );
  });

  it("changes the settings of an endpoint, and keeps those the form does not know", async () => {
    const api = fakeApi();
    api.config.secrets.set("test/12", [
      { field: "password", keyId: "test-1", updatedAt: "2026-11-02T09:30:00.000Z" },
    ]);
    const settings = {
      host: "old.test",
      port: "2222",
      user: "edi",
      password: { stored: "password" },
      hostKeyAlgorithms: ["ssh-ed25519"],
      retries: 3,
      verbose: true,
    };
    api.config.endpoints.push(endpoint({ settings }));
    const user = await open(api);
    await user.click(
      await screen.findByRole("button", { name: "Change the endpoint “retailer-sftp”" }),
    );
    const form = screen.getByRole("form", { name: "Change the endpoint “retailer-sftp”" });
    expect(within(form).getByText(/^Remote SFTP server, Retailer\./)).toBeTruthy();
    const host = within(form).getByLabelText(/^Name or address of the server/);
    await user.clear(host);
    await user.type(host, "new.test");
    await user.click(within(form).getByLabelText(/^Enabled/));
    await user.click(within(form).getByRole("button", { name: "Add a setting" }));
    const names = within(form).getAllByLabelText("Setting");
    await user.type(names.at(-1) as HTMLElement, "allowEmpty");
    await user.selectOptions(
      within(form).getAllByLabelText("Type").at(-1) as HTMLElement,
      "Yes or no",
    );
    await user.click(within(form).getByRole("button", { name: "Remove the setting “retries”" }));
    await user.click(within(form).getByRole("button", { name: "Save" }));

    const notice = await screen.findByText("The endpoint “retailer-sftp” is saved.");
    expect(document.activeElement).toBe(notice);
    expect(api.config.endpoints[0]).toMatchObject({ name: "retailer-sftp", enabled: false });
    // The port an earlier form saved as text is now the number the connectors take.
    expect(api.config.endpoints[0]?.settings).toEqual({
      host: "new.test",
      port: 2222,
      user: "edi",
      password: { stored: "password" },
      hostKeyAlgorithms: ["ssh-ed25519"],
      verbose: true,
      allowEmpty: true,
    });
    // Every secret it names is stored: nothing to store, so no panel opens.
    expect(screen.queryByRole("region", { name: /^Sealed secrets/ })).toBeNull();
  });

  it("refuses the value of a secret before it is sent, and never shows one saved before", async () => {
    const api = fakeApi();
    api.config.endpoints.push(endpoint({ settings: { host: "a.test", password: "hunter2" } }));
    const user = await open(api);
    await user.click(
      await screen.findByRole("button", { name: "Change the endpoint “retailer-sftp”" }),
    );
    const form = screen.getByRole("form", { name: "Change the endpoint “retailer-sftp”" });
    expect(document.body.innerHTML).not.toContain("hunter2");
    expect([...form.querySelectorAll("input")].map((input) => input.value)).not.toContain(
      "hunter2",
    );
    const password = within(form).getByRole("group", { name: /^Password/ });
    await user.selectOptions(
      within(password).getByLabelText("Where the secret is"),
      "A variable of the connectors",
    );
    await user.type(within(password).getByLabelText("Name of the variable"), "RETAILER_PASSWORD");

    await user.click(within(form).getByRole("button", { name: "Add a setting" }));
    await user.type(within(form).getByLabelText("Setting"), "apiToken");
    await user.type(within(form).getByLabelText("Value"), "s3cret");
    await user.click(within(form).getByRole("button", { name: "Save" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "The setting “apiToken” has the value of a secret: remove the value and give the name of the secret instead.",
    );
    expect(api.calls.some((call) => call.startsWith("PATCH"))).toBe(false);
    // The focus is on the setting to change, which is read with the problem.
    const value = within(form).getByLabelText("Value");
    expect(document.activeElement).toBe(value);
    expect(value.getAttribute("aria-describedby")).toBe(screen.getByRole("alert").id);
    // And what was typed there is hidden, as in the list.
    expect((value as HTMLInputElement).type).toBe("password");

    await user.selectOptions(within(form).getByLabelText("Type"), "Secret, by its name");
    // What was typed as a value is not taken for the name of the secret.
    const name = within(form).getByLabelText(/^Field of the sealed secret/) as HTMLInputElement;
    expect(name.value).toBe("");
    await user.type(name, "token");
    await user.click(within(form).getByRole("button", { name: "Save" }));
    await screen.findByText(/its settings name a secret that is not stored yet/i);
    const secrets = "Sealed secrets of “retailer-sftp”";
    await waitFor(() => expect(document.activeElement?.textContent).toBe(secrets));
    expect(api.config.endpoints[0]?.settings).toEqual({
      host: "a.test",
      password: { env: "RETAILER_PASSWORD" },
      apiToken: { stored: "token" },
    });
  });

  it("opens the secrets again, with the focus, when a second save still names one to store", async () => {
    const api = fakeApi();
    api.config.endpoints.push(endpoint({ settings: { password: { stored: "password" } } }));
    const user = await open(api);
    const secrets = "Sealed secrets of “retailer-sftp”";
    for (const _ of [1, 2]) {
      await user.click(
        await screen.findByRole("button", { name: "Change the endpoint “retailer-sftp”" }),
      );
      await user.click(screen.getByRole("button", { name: "Save" }));
      await screen.findByText(/store it below/);
      await waitFor(() => expect(document.activeElement?.textContent).toBe(secrets));
    }
    // What it said is over once something else is opened.
    await user.click(
      screen.getByRole("button", { name: "Test the connection to “retailer-sftp”" }),
    );
    expect(screen.queryByText(/store it below/)).toBeNull();
  });

  it("cannot be cancelled while it is saved, and does nothing to another environment", async () => {
    const api = fakeApi();
    api.config.endpoints.push(endpoint({}));
    let answer: () => void = () => {};
    const { fetch } = api;
    const slow = {
      ...api,
      fetch: (async (input: string, init?: RequestInit) => {
        if (init?.method === "PATCH") {
          await new Promise<void>((resolve) => {
            answer = resolve;
          });
        }
        return fetch(input, init);
      }) as typeof globalThis.fetch,
    };
    const user = await open(slow);
    await user.click(
      await screen.findByRole("button", { name: "Change the endpoint “retailer-sftp”" }),
    );
    await user.type(screen.getByLabelText("Name"), "-2");
    await user.click(screen.getByRole("button", { name: "Save" }));
    // It would be saved all the same, and nobody told.
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("form", { name: "Change the endpoint “retailer-sftp”" })).toBeTruthy();
    vi.spyOn(globalThis, "confirm").mockReturnValue(true);
    await user.selectOptions(screen.getByLabelText("Environment"), "production");
    await user.click(screen.getByRole("button", { name: "New endpoint" }));
    await user.type(screen.getByLabelText("Name"), "another");
    answer();
    await waitFor(() => expect(api.calls.some((call) => call.startsWith("PATCH"))).toBe(true));
    await user.type(screen.getByLabelText("Name"), " one");
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("another one");
    expect(screen.queryByText(/is saved\.$/)).toBeNull();
  });

  it("names each row added, and moves the focus to it, then back when it is removed", async () => {
    const api = fakeApi();
    const user = await open(api);
    await user.click(screen.getByRole("button", { name: "New endpoint" }));
    const add = screen.getByRole("button", { name: "Add a setting" });
    await user.click(add);
    const row = screen.getByRole("group", { name: "Setting 1" });
    expect(document.activeElement).toBe(within(row).getByLabelText("Setting"));
    await user.keyboard("timeout");
    expect(screen.getByRole("group", { name: "timeout" })).toBe(row);
    await user.click(within(row).getByRole("button", { name: "Remove the setting “timeout”" }));
    expect(document.activeElement).toBe(add);
  });

  it("says what the connection test still needs, in its panel", async () => {
    const api = fakeApi();
    api.config.endpoints.push(endpoint({ settings: { host: "a.test", user: "edi" } }));
    const user = await open(api);
    await user.click(
      await screen.findByRole("button", { name: "Test the connection to “retailer-sftp”" }),
    );
    const panel = screen.getByRole("region", { name: "Connection test of “retailer-sftp”" });
    expect(
      within(panel).getByText(
        "To be tested, its settings still need password or privateKey and hostKeyFingerprint or knownHostsFile.",
      ),
    ).toBeTruthy();
  });

  it("shows the id of an endpoint, which the configuration of the connectors names", async () => {
    const api = fakeApi();
    api.config.endpoints.push(endpoint({}));
    await open(api);
    const row = (await screen.findByRole("rowheader", { name: "retailer-sftp" })).closest("tr");
    expect(within(row as HTMLElement).getByText("12").tagName).toBe("CODE");
  });
});
