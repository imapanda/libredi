import type { Components } from "@libredi/contracts/api";
import { createMemoryHistory } from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.tsx";
import { changesOf } from "./changes.ts";
import { fakeApi } from "./test-api.ts";

type Schemas = Components["schemas"];
const stamp = { createdAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-01T10:00:00.000Z" };
const QUESTION = "What you typed in the form is not saved. Lose it?";

const partner = (id: string, name: string): Schemas["Partner"] => ({
  id,
  environment: "test",
  name,
  active: true,
  identifiers: [{ scheme: "gln", qualifier: "14", value: "9520000000011" }],
  ...stamp,
});
const ENDPOINT = {
  id: "12",
  environment: "test",
  partnerId: "1",
  name: "retailer-sftp",
  kind: "sftp-remote",
  settings: { host: "a.test", port: 22, user: "edi" },
  enabled: true,
  ...stamp,
} as Schemas["Endpoint"];
const FLOW = {
  id: "30",
  environment: "test",
  partnerId: "1",
  name: "orders",
  direction: "inbound",
  syntax: "edifact",
  messageType: "ORDERS",
  messageVersion: "D.96A",
  associationCode: "",
  sourceEndpointId: null,
  destinationEndpointId: "12",
  validation: "strict",
  acknowledgement: "none",
  settings: { format: { format: "json" } },
  enabled: true,
  mappings: [],
  ...stamp,
} as Schemas["Flow"];

async function open(path: string, prepare: (api: ReturnType<typeof fakeApi>) => void = () => {}) {
  const api = fakeApi();
  api.config.partners.push(partner("1", "Retailer"));
  api.config.endpoints.push({ ...ENDPOINT });
  api.config.flows.push({ ...FLOW });
  prepare(api);
  const history = createMemoryHistory({ initialEntries: [path] });
  render(<App baseUrl="/api" fetch={api.fetch} history={history} language="en" />);
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("API token"), api.add("root", "admin"));
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  return { api, user };
}
afterEach(() => {
  vi.restoreAllMocks();
});

describe("what a form saves", () => {
  it("is what differs, whatever the order of the keys", () => {
    const before = { name: "a", settings: { host: "h", port: 22 }, enabled: true };
    expect(changesOf(before, { ...before, settings: { port: 22, host: "h" } })).toBeUndefined();
    expect(changesOf(before, { ...before, settings: { host: "h" }, enabled: false })).toEqual({
      settings: { host: "h" },
      enabled: false,
    });
    expect(changesOf({ to: null }, { to: "3" })).toEqual({ to: "3" });
  });

  it("leaves what another person changed in an endpoint meanwhile", async () => {
    const { api, user } = await open("/endpoints");
    await user.click(
      await screen.findByRole("button", { name: "Change the endpoint “retailer-sftp”" }),
    );
    // Turned off and moved by someone else, while the form is open.
    Object.assign(api.config.endpoints[0] as object, {
      enabled: false,
      settings: { ...ENDPOINT.settings, host: "b.test" },
    });
    await user.clear(screen.getByLabelText("Name"));
    await user.type(screen.getByLabelText("Name"), "retailer");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("The endpoint “retailer” is saved.")).toBeTruthy();
    expect(api.config.endpoints[0]).toMatchObject({
      name: "retailer",
      enabled: false,
      settings: { host: "b.test", port: 22 },
    });
  });

  it("leaves what another person changed in a partner or a flow meanwhile", async () => {
    const { api, user } = await open("/partners");
    await user.click(await screen.findByRole("button", { name: "Change the partner “Retailer”" }));
    Object.assign(api.config.partners[0] as object, { active: false });
    await user.type(screen.getByLabelText("Name"), " East");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("“Retailer East” is saved.")).toBeTruthy();
    expect(api.config.partners[0]).toMatchObject({ name: "Retailer East", active: false });

    await user.click(screen.getByRole("link", { name: "Flows" }));
    await user.click(await screen.findByRole("button", { name: "Change the flow “orders”" }));
    Object.assign(api.config.flows[0] as object, {
      acknowledgement: "contrl",
      sourceEndpointId: "12",
    });
    await user.type(screen.getByLabelText("Name"), " D96A");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("“orders D96A” is saved.")).toBeTruthy();
    expect(api.config.flows[0]).toMatchObject({
      name: "orders D96A",
      acknowledgement: "contrl",
      sourceEndpointId: "12",
    });
  }, 20_000);
});

describe("a form half filled", () => {
  it("is asked about before a link or another environment, and not when unchanged", async () => {
    const confirm = vi.spyOn(globalThis, "confirm").mockReturnValue(false);
    const { api, user } = await open("/partners", (api) => {
      api.config.partners.push(partner("2", "Wholesaler"));
    });
    const edit = (of: string) =>
      screen.findByRole("button", { name: `Change the partner “${of}”` });
    await user.click(await edit("Retailer"));
    // Nothing is thrown away by a click in the list, and nothing is sent when nothing changed.
    expect((await edit("Wholesaler")).hasAttribute("disabled")).toBe(true);
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("“Retailer” is saved.");
    expect(api.calls.some((call) => call.startsWith("PATCH"))).toBe(false);
    await user.click(await edit("Wholesaler"));
    await user.selectOptions(screen.getByLabelText("Environment"), "production");
    await user.selectOptions(screen.getByLabelText("Environment"), "test");
    expect(confirm).not.toHaveBeenCalled();

    await user.click(await edit("Wholesaler"));
    const name = () => (screen.getByLabelText("Name") as HTMLInputElement).value;
    await user.type(screen.getByLabelText("Name"), " North");
    await user.selectOptions(screen.getByLabelText("Environment"), "production");
    await user.click(screen.getByRole("link", { name: "Endpoints" }));
    await waitFor(() => expect(confirm.mock.calls).toEqual([[QUESTION], [QUESTION]]));
    expect(name()).toBe("Wholesaler North");
    expect((screen.getByLabelText("Environment") as HTMLSelectElement).value).toBe("test");

    confirm.mockReturnValue(true);
    await user.click(screen.getByRole("link", { name: "Endpoints" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Endpoints" })).toBeTruthy();
    // Nothing is left to lose.
    await user.click(screen.getByRole("link", { name: "Partners" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Partners" })).toBeTruthy();
    expect(confirm).toHaveBeenCalledTimes(3);
  }, 20_000);

  it("is asked about for the alert settings of another environment, until they are saved", async () => {
    const confirm = vi.spyOn(globalThis, "confirm").mockReturnValue(false);
    const { user } = await open("/alerts");
    const stuck = (await screen.findByLabelText(/^A message stays in a step/)) as HTMLInputElement;
    await user.type(stuck, "5");
    const environment = screen.getByLabelText("Environment") as HTMLSelectElement;
    expect(environment.value).toBe("production");
    await user.selectOptions(environment, "test");
    expect(confirm.mock.calls).toEqual([[QUESTION]]);
    expect(environment.value).toBe("production");

    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText(/^The alert settings are saved/);
    await user.selectOptions(environment, "test");
    await waitFor(() => expect(environment.value).toBe("test"));
    expect(confirm).toHaveBeenCalledTimes(1);

    // Agreed to once, although the address changes with the environment.
    confirm.mockReturnValue(true);
    await user.type(await screen.findByLabelText(/^A message stays in a step/), "5");
    await user.selectOptions(environment, "production");
    await waitFor(() => expect(environment.value).toBe("production"));
    expect(confirm).toHaveBeenCalledTimes(2);
  }, 20_000);
});

describe("the list under a form", () => {
  it("gives the focus to what the filter found, when it hides the line of the form", async () => {
    const { user } = await open("/partners", (api) => {
      for (let i = 2; i <= 12; i++) api.config.partners.push(partner(String(i), `Shop ${i}`));
    });
    await user.click(await screen.findByRole("button", { name: "Change the partner “Retailer”" }));
    await user.type(screen.getByRole("searchbox"), "shop");
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Change the partner “Retailer”" })).toBeNull(),
    );
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(document.activeElement?.textContent).toBe("Shown: 11. Found: 11, of 12.");
  }, 20_000);

  it("drops the outcome of a connection test when the endpoint is changed", async () => {
    const { user } = await open("/endpoints");
    await user.click(
      await screen.findByRole("button", { name: "Test the connection to “retailer-sftp”" }),
    );
    const panel = screen.getByRole("region", { name: /^Connection test of/ });
    await user.click(within(panel).getByRole("button", { name: "Run the test" }));
    await within(panel).findByText(/^Every step passed/);
    await user.click(screen.getByRole("button", { name: "Change the endpoint “retailer-sftp”" }));
    await user.clear(screen.getByLabelText(/^Name or address of the server/));
    await user.type(screen.getByLabelText(/^Name or address of the server/), "b.test");
    await user.click(screen.getByRole("button", { name: "Save" }));
    const saved = await screen.findByText("The endpoint “retailer-sftp” is saved.");
    expect(screen.queryByRole("region", { name: /^Connection test of/ })).toBeNull();
    expect(document.activeElement).toBe(saved);
  }, 20_000);
});
