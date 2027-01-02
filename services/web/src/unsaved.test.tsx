import type { Components } from "@libredi/contracts/api";
import { createMemoryHistory } from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.tsx";
import { changesOf, rebased } from "./changes.ts";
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

  it("is put on the record as it is now: what was typed stays, and the rest follows", () => {
    const opened = { name: "a", host: "h", port: 22, list: ["x"], gone: 1 };
    const now = { name: "a", host: "b", port: 2222, list: ["x", "y"], added: 2 };
    expect(rebased({ ...opened, name: "mine", port: 2200 }, opened, now as never)).toEqual({
      held: { name: "mine", host: "b", port: 2200, list: ["x", "y"], added: 2 },
      theirs: ["host", "port", "list", "added", "gone"],
      both: ["port"],
    });
    // The same change made by both is no conflict; what one removed and the other changed is.
    expect(rebased({ ...opened, host: "b" }, opened, { ...opened, host: "b" }).both).toEqual([]);
    const { host: _removed, ...without } = opened;
    expect(rebased(without as typeof opened, opened, { ...opened, host: "b" })).toMatchObject({
      held: without,
      both: ["host"],
    });
  });
});

describe("a record that someone else changes while its form is open (#687)", () => {
  /** What another person saves meanwhile. */
  const theyChange = (record: object | undefined, changes: object) =>
    Object.assign(record ?? {}, changes, { updatedAt: "2026-11-02T08:00:00.000Z" });
  const save = () => screen.getByRole("button", { name: "Save" });
  const shownIn = (label: string | RegExp) =>
    (screen.getByLabelText(label) as HTMLInputElement).value;

  it("keeps what was typed in an endpoint, and shows what the other person changed", async () => {
    const { api, user } = await open("/endpoints");
    await user.click(
      await screen.findByRole("button", { name: "Change the endpoint “retailer-sftp”" }),
    );
    theyChange(api.config.endpoints[0], {
      enabled: false,
      settings: { host: "b.test", port: 2222, user: "edi", poll: 60 },
    });
    await user.clear(screen.getByLabelText("Name"));
    await user.type(screen.getByLabelText("Name"), "retailer");
    await user.clear(screen.getByLabelText(/^Port/));
    await user.type(screen.getByLabelText(/^Port/), "2200");
    await user.click(save());

    const notice = await screen.findByRole("alert");
    expect(notice.textContent).toMatch(/^Not saved yet: someone else changed this/);
    expect(notice.textContent).toContain("(Status, Other settings, host, and port)");
    expect(
      within(notice)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["port, now: port: 2222"]);
    expect(api.config.endpoints[0]?.name).toBe("retailer-sftp");
    // The form: theirs where nothing was typed, and what was typed.
    expect(shownIn("Name")).toBe("retailer");
    expect(shownIn(/^Port/)).toBe("2200");
    expect(shownIn(/^Name or address of the server/)).toBe("b.test");
    expect((screen.getByLabelText(/^Enabled/) as HTMLInputElement).checked).toBe(false);

    await user.click(save());
    expect(await screen.findByText("The endpoint “retailer” is saved.")).toBeTruthy();
    expect(api.config.endpoints[0]).toMatchObject({
      name: "retailer",
      enabled: false,
      settings: { host: "b.test", port: 2200, user: "edi", poll: 60 },
    });
  }, 20_000);

  it("does the same for a partner and a flow", async () => {
    const { api, user } = await open("/partners");
    await user.click(await screen.findByRole("button", { name: "Change the partner “Retailer”" }));
    theyChange(api.config.partners[0], { name: "Retailer West", active: false });
    await user.type(screen.getByLabelText("Name"), " East");
    await user.click(save());
    const both = await screen.findByText(/^You both changed these/);
    expect(both.nextElementSibling?.textContent).toBe("Name, now: Retailer West");
    expect(shownIn("Name")).toBe("Retailer East");
    await user.click(save());
    expect(await screen.findByText("“Retailer East” is saved.")).toBeTruthy();
    expect(api.config.partners[0]).toMatchObject({ name: "Retailer East", active: false });

    await user.click(screen.getByRole("link", { name: "Flows" }));
    await user.click(await screen.findByRole("button", { name: "Change the flow “orders”" }));
    // Something the form does not show, and which a save of its settings must not lose.
    const settings = { ...FLOW.settings, parties: { test: [] } };
    theyChange(api.config.flows[0], { destinationEndpointId: null, settings });
    await user.selectOptions(screen.getByLabelText("Source endpoint"), "retailer-sftp");
    await user.click(save());
    expect(await screen.findByText(/^Not saved yet.*\(Destination endpoint\)/)).toBeTruthy();
    expect(shownIn("Destination endpoint")).toBe("");
    await user.click(save());
    expect(await screen.findByText("“orders” is saved.")).toBeTruthy();
    expect(api.config.flows[0]).toMatchObject({
      destinationEndpointId: null,
      sourceEndpointId: "12",
      settings,
    });
  }, 20_000);

  it("knows the version and the endpoint that the other person gave a flow", async () => {
    const { api, user } = await open("/flows", (api) => {
      api.config.mappings.push({
        id: "7",
        name: "orders in",
        latestVersion: 1,
        createdAt: stamp.createdAt,
      });
      Object.assign(api.config.flows[0] ?? {}, { mappings: [{ mappingId: "7", version: 1 }] });
    });
    await user.click(await screen.findByRole("button", { name: "Change the flow “orders”" }));
    Object.assign(api.config.mappings[0] ?? {}, { latestVersion: 2 });
    api.config.endpoints.push({ ...ENDPOINT, id: "13", name: "new-sftp" });
    theyChange(api.config.flows[0], {
      mappings: [{ mappingId: "7", version: 2 }],
      sourceEndpointId: "13",
    });
    await user.type(screen.getByLabelText("Name"), " 2");
    await user.click(save());
    await screen.findByText(/^Not saved yet/);
    expect(shownIn("Mapping version")).toBe("2");
    // The browser sends nothing of a form that has an invalid field.
    await waitFor(() =>
      expect((screen.getByLabelText("Mapping version") as HTMLInputElement).max).toBe("2"),
    );
    const source = screen.getByLabelText("Source endpoint") as HTMLSelectElement;
    await waitFor(() => expect(source.selectedOptions[0]?.textContent).toBe("new-sftp"));
    await user.click(save());
    expect(await screen.findByText("“orders 2” is saved.")).toBeTruthy();
    expect(api.config.flows[0]).toMatchObject({
      mappings: [{ mappingId: "7", version: 2 }],
      sourceEndpointId: "13",
    });
  }, 20_000);

  it("does the same for the alert settings, which stay on the page once saved", async () => {
    const { api, user } = await open("/alerts");
    const stuck = (await screen.findByLabelText(/^A message stays in a step/)) as HTMLInputElement;
    await user.type(stuck, "5");
    await user.click(save());
    await screen.findByText(/^The alert settings are saved/);
    // The next save is made from this one.
    await user.type(stuck, "0");
    await user.click(save());
    await waitFor(() => expect(api.config.alertUpdates).toHaveLength(2));
    await screen.findByText(/^The alert settings are saved/);

    const now = api.config.alertSettings.get("production");
    if (now === undefined) throw new Error("nothing was saved");
    api.config.alertSettings.set("production", {
      ...now,
      failed: false,
      savedAt: "2030-10-16T09:00:00.000Z",
    });
    await user.clear(stuck);
    await user.type(stuck, "30");
    await user.click(save());
    expect(await screen.findByText(/^Not saved yet.*\(A message failed\)/)).toBeTruthy();
    expect(stuck.value).toBe("30");
    await user.click(save());
    await waitFor(() =>
      expect(api.config.alertSettings.get("production")).toMatchObject({
        failed: false,
        stuckAfterMinutes: 30,
      }),
    );
  }, 20_000);

  it("keeps what is typed while the record is read again, and says a second change too", async () => {
    let answer: (() => void) | undefined;
    const { api, user } = await open("/partners", (api) => {
      const { fetch } = api;
      // The list read after the refusal takes its time.
      api.fetch = (async (input: string, init?: RequestInit) => {
        const refused = api.calls.some((call) => call.startsWith("PATCH"));
        if (refused && answer === undefined && String(input).endsWith("/partners")) {
          await new Promise<void>((resolve) => {
            answer = resolve;
          });
        }
        return fetch(input, init);
      }) as typeof api.fetch;
    });
    await user.click(await screen.findByRole("button", { name: "Change the partner “Retailer”" }));
    theyChange(api.config.partners[0], { active: false });
    await user.type(screen.getByLabelText("Name"), " East");
    await user.click(save());
    await waitFor(() => expect(answer).toBeDefined());
    await user.type(screen.getByLabelText("Name"), " 2");
    answer?.();
    expect(await screen.findByText(/^Not saved yet.*\(Status\)/)).toBeTruthy();
    expect(shownIn("Name")).toBe("Retailer East 2");

    // Saved once more by the other person, without a difference that this form shows.
    Object.assign(api.config.partners[0] ?? {}, { updatedAt: "2026-11-02T08:30:00.000Z" });
    await user.click(save());
    expect(await screen.findByText(/^Not saved yet.*Nothing that this form shows/)).toBeTruthy();
    await user.click(save());
    expect(await screen.findByText("“Retailer East 2” is saved.")).toBeTruthy();
    expect(api.config.partners[0]).toMatchObject({ name: "Retailer East 2", active: false });
  }, 20_000);

  it("leaves another refusal as it is", async () => {
    const { api, user } = await open("/partners");
    await user.click(await screen.findByRole("button", { name: "Change the partner “Retailer”" }));
    await user.type(screen.getByLabelText("Name"), " East");
    api.config.partners.length = 0;
    await user.click(save());
    expect((await screen.findByRole("alert")).textContent).toMatch(/could not be saved/);
    expect(screen.queryByText(/^Not saved yet/)).toBeNull();
  });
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
