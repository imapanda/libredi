import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createMemoryHistory } from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { App } from "../../App.tsx";
import { fakeApi } from "../../test-api.ts";
import type { Flow } from "./flow.ts";

const stamp = { createdAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-01T10:00:00.000Z" };
const layout = readFileSync(
  join(process.cwd(), "../../examples/flows/csv-to-desadv/despatch.csv.yaml"),
  "utf8",
);

async function open(prepare: (api: ReturnType<typeof fakeApi>) => void = () => {}) {
  const api = fakeApi();
  api.config.partners.push({
    id: "1",
    environment: "test",
    name: "Retailer",
    active: true,
    identifiers: [{ scheme: "gln", qualifier: "14", value: "9520000000011" }],
    ...stamp,
  });
  for (const [id, name, partnerId] of [
    ["2", "partner-in", "1"],
    ["3", "erp-despatch", null],
  ] as const) {
    api.config.endpoints.push({
      id,
      name,
      partnerId,
      environment: "test",
      kind: "local-folder",
      settings: {},
      enabled: true,
      ...stamp,
    });
  }
  for (const [id, name, latestVersion] of [
    ["7", "despatch in", 2],
    ["8", "desadv out", 1],
  ] as const) {
    api.config.mappings.push({ id, name, latestVersion, createdAt: stamp.createdAt });
  }
  prepare(api);
  const history = createMemoryHistory({ initialEntries: ["/flows"] });
  render(<App baseUrl="/api" fetch={api.fetch} history={history} language="en" />);
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("API token"), api.add("root", "admin"));
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  await screen.findByRole("button", { name: "New flow" });
  return { api, user };
}

const incomplete: Flow = {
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
  destinationEndpointId: null,
  validation: "strict",
  acknowledgement: "contrl",
  settings: { message: { agency: "UN" } } as unknown as Flow["settings"],
  enabled: true,
  mappings: [],
  ...stamp,
};

describe("the form of a flow (#734)", () => {
  it("creates an outbound flow the worker can run: its chain, its format, its envelope", async () => {
    const { api, user } = await open();
    await user.click(screen.getByRole("button", { name: "New flow" }));
    const form = screen.getByRole("form", { name: "New flow" });
    await user.type(within(form).getByLabelText("Name"), "despatches");
    await user.selectOptions(await within(form).findByLabelText("Partner"), "Retailer");
    await user.selectOptions(within(form).getByLabelText("Direction"), "Outbound");
    await user.clear(within(form).getByLabelText("Message type"));
    await user.type(within(form).getByLabelText("Message type"), "DESADV");
    await user.type(within(form).getByLabelText("Association code (optional)"), "EAN007");
    await user.selectOptions(within(form).getByLabelText("Source endpoint"), "erp-despatch");
    const needs = () =>
      within(form)
        .queryByText("The worker cannot run this flow yet:")
        ?.parentElement?.querySelectorAll("li").length ?? 0;
    // A mapping, a format, a destination and an envelope.
    expect(needs()).toBe(4);
    await user.selectOptions(within(form).getByLabelText("Destination endpoint"), "partner-in");

    const first = within(form).getByRole("group", { name: "Mapping 1" });
    await user.selectOptions(within(first).getByLabelText("Mapping"), "despatch in");
    await user.click(within(form).getByRole("button", { name: "Add a mapping" }));
    const second = within(form).getByRole("group", { name: "Mapping 2" });
    await waitFor(() =>
      expect(document.activeElement).toBe(within(second).getByLabelText("Mapping")),
    );
    await user.selectOptions(within(second).getByLabelText("Mapping"), "desadv out");

    await user.upload(
      within(form).getByLabelText("Take it from a file"),
      new File([layout], "despatch.csv.yaml"),
    );
    const format = within(form).getByLabelText("ERP format (YAML or JSON)") as HTMLTextAreaElement;
    await waitFor(() => expect(format.value).toBe(layout));
    // The recipient is the partner, by the identifier it has here.
    const recipient = within(form).getByLabelText("Recipient: the partner's identifier");
    expect((recipient as HTMLInputElement).value).toBe("9520000000011");
    expect(needs()).toBe(1);
    await user.type(within(form).getByLabelText("Sender: your identifier"), "9520000000035");
    expect(needs()).toBe(0);
    await user.click(within(form).getByRole("button", { name: "Save" }));

    const saved = await screen.findByText("“despatches” is saved.");
    expect(document.activeElement).toBe(saved);
    expect(api.config.flows[0]).toMatchObject({
      partnerId: "1",
      direction: "outbound",
      messageType: "DESADV",
      associationCode: "EAN007",
      sourceEndpointId: "3",
      destinationEndpointId: "2",
      mappings: [
        { mappingId: "7", version: 2 },
        { mappingId: "8", version: 1 },
      ],
      settings: {
        format: parse(layout),
        envelope: {
          syntax: { identifier: "UNOC", version: 3 },
          sender: { id: "9520000000035", qualifier: "14" },
          recipient: { id: "9520000000011", qualifier: "14" },
        },
      },
    });
    expect(screen.queryByText("The worker cannot run this flow yet:")).toBeNull();
  });

  it("sends to the partner chosen last, unless the recipient was typed", async () => {
    const { user } = await open((api) => {
      api.config.partners.push({
        id: "4",
        environment: "test",
        name: "Wholesaler",
        active: true,
        identifiers: [{ scheme: "edifact", qualifier: "ZZ", value: "WHOLESALE" }],
        ...stamp,
      });
    });
    await user.click(screen.getByRole("button", { name: "New flow" }));
    await user.selectOptions(screen.getByLabelText("Direction"), "Outbound");
    const partner = await screen.findByLabelText("Partner");
    const value = (label: string) => (screen.getByLabelText(label) as HTMLInputElement).value;
    await user.selectOptions(partner, "Retailer");
    await user.selectOptions(partner, "Wholesaler");
    expect(value("Recipient: the partner's identifier")).toBe("WHOLESALE");
    expect(value("Qualifier of the recipient")).toBe("ZZ");
    await user.clear(screen.getByLabelText("Recipient: the partner's identifier"));
    await user.type(screen.getByLabelText("Recipient: the partner's identifier"), "HUB");
    await user.selectOptions(partner, "Retailer");
    expect(value("Recipient: the partner's identifier")).toBe("HUB");
  });

  it("shows the endpoint of the CONTRLs a flow names, even one that does not exist", async () => {
    const { user } = await open((api) =>
      api.config.flows.push({
        ...incomplete,
        settings: { acknowledgements: { endpoint: "gone" } } as unknown as Flow["settings"],
      }),
    );
    await user.click(await screen.findByRole("button", { name: "Change the flow “orders”" }));
    const select = (await screen.findByLabelText(
      "Endpoint the CONTRLs go to",
    )) as HTMLSelectElement;
    await waitFor(() => expect(select.options).toHaveLength(4));
    expect(select.value).toBe("gone");
  });

  it("says in the list what a flow needs, and gives it by changing the flow", async () => {
    const { api, user } = await open((given) => given.config.flows.push({ ...incomplete }));
    const row = (await screen.findByRole("rowheader", { name: "orders" })).closest("tr");
    const needs = () =>
      within(row as HTMLElement)
        .queryAllByRole("listitem")
        .map((item) => item.textContent);
    expect(needs()).toEqual([
      "it has no mapping",
      "it has no ERP format",
      "it has no destination endpoint",
      "it sends CONTRLs, and has no endpoint for them",
    ]);
    await user.click(screen.getByRole("button", { name: "Change the flow “orders”" }));
    const form = screen.getByRole("form", { name: "Change the flow “orders”" });
    expect(within(form).getByText(/^Retailer, Inbound, ORDERS D\.96A\./)).toBeTruthy();
    expect(within(form).queryByLabelText("Partner")).toBeNull();

    const format = within(form).getByLabelText("ERP format (YAML or JSON)");
    await user.type(format, "format: excel");
    await user.click(within(form).getByRole("button", { name: "Save" }));
    const problem = await within(form).findByRole("alert");
    expect(problem.textContent).toMatch(/^The ERP format does not say what it is/);
    expect(document.activeElement).toBe(format);
    expect(format.getAttribute("aria-describedby")).toContain(problem.id);
    expect(api.calls.some((call) => call.startsWith("PATCH"))).toBe(false);

    await user.clear(format);
    await user.type(format, "format: json");
    await user.selectOptions(
      within(form).getByLabelText("Endpoint the CONTRLs go to"),
      "partner-in",
    );
    await user.selectOptions(within(form).getByLabelText("Destination endpoint"), "erp-despatch");
    await user.click(within(form).getByRole("button", { name: "Add a mapping" }));
    const step = within(form).getByRole("group", { name: "Mapping 1" });
    await user.selectOptions(within(step).getByLabelText("Mapping"), "despatch in");
    await user.click(within(form).getByRole("button", { name: "Save" }));
    await screen.findByText("“orders” is saved.");
    expect(api.config.flows[0]).toMatchObject({
      destinationEndpointId: "3",
      mappings: [{ mappingId: "7", version: 2 }],
      // What the form does not show is kept.
      settings: {
        message: { agency: "UN" },
        format: { format: "json" },
        acknowledgements: { endpoint: "partner-in" },
      },
    });
    await waitFor(() => expect(needs()).toEqual(["despatch in, version 2"]));
  });
});
