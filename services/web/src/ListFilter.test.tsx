import { createMemoryHistory } from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { App } from "./App.tsx";
import { filterItems, LINES } from "./ListFilter.tsx";
import { fakeApi } from "./test-api.ts";

const stamp = { createdAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-01T10:00:00.000Z" };

async function open(path: string, prepare: (api: ReturnType<typeof fakeApi>) => void) {
  const api = fakeApi();
  prepare(api);
  const history = createMemoryHistory({ initialEntries: [path] });
  render(<App baseUrl="/api" fetch={api.fetch} history={history} language="en" />);
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("API token"), api.add("reader", "viewer"));
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  return user;
}

/** `count` partners, each with a GLN of the prefix kept for examples. */
function partners(api: ReturnType<typeof fakeApi>, count: number) {
  for (let i = 1; i <= count; i++) {
    api.config.partners.push({
      id: String(i),
      environment: "test",
      name: i === 7 ? "Épicerie du Nord" : `Retailer ${i}`,
      active: true,
      identifiers: [{ scheme: "gln", qualifier: "14", value: String(9_520_000_000_000 + i) }],
      ...stamp,
    });
  }
}
const lines = (name: string) =>
  within(screen.getByRole("table", { name })).getAllByRole("rowheader").length;

describe("finding a line in a long list", () => {
  it("looks for every word, without case nor accents, in the order of the list", () => {
    const items = ["Épicerie du Nord", "Nord Express", "epicerie"];
    const find = (asked: string) => filterItems(items, asked, (item) => item);
    expect(find("  ")).toEqual(items);
    expect(find("EPICERIE")).toEqual(["Épicerie du Nord", "epicerie"]);
    expect(find("nord épi")).toEqual(["Épicerie du Nord"]);
    expect(find("sud")).toEqual([]);
  });

  it("draws a hundred partners at a time, and finds one by its name or its identifier", async () => {
    const user = await open("/partners", (api) => partners(api, 250));
    const filter = await screen.findByRole("searchbox", { name: "Find in the list" });
    expect(lines("Partners")).toBe(LINES);
    expect(screen.getByText("Shown: 100. Found: 250, of 250.")).toBeTruthy();

    await user.type(filter, "epicerie");
    await waitFor(() => expect(lines("Partners")).toBe(1));
    expect(screen.getByText("Shown: 1. Found: 1, of 250.")).toBeTruthy();
    await user.clear(filter);
    await user.type(filter, "9520000000249");
    expect(await screen.findByRole("rowheader", { name: "Retailer 249" })).toBeTruthy();

    await user.clear(filter);
    await waitFor(() => expect(lines("Partners")).toBe(LINES));
    await user.click(screen.getByRole("button", { name: "Show more" }));
    expect(lines("Partners")).toBe(2 * LINES);
    await user.click(screen.getByRole("button", { name: "Show more" }));
    expect(lines("Partners")).toBe(250);
    // The button goes with the last lines: the focus goes to the count.
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
    await waitFor(() =>
      expect(document.activeElement?.textContent).toBe("Shown: 250. Found: 250, of 250."),
    );
  }, 20_000);

  it("finds the endpoints and the flows of a partner by its name", async () => {
    const user = await open("/endpoints", (api) => {
      partners(api, 20);
      for (let i = 1; i <= 20; i++) {
        api.config.endpoints.push({
          id: String(100 + i),
          environment: "test",
          partnerId: i === 20 ? null : String(i),
          name: `endpoint-${i}`,
          kind: "sftp-folder",
          settings: {},
          enabled: true,
          ...stamp,
        });
        api.config.flows.push({
          id: String(200 + i),
          environment: "test",
          partnerId: String(i),
          name: `flow ${i}`,
          direction: "inbound",
          syntax: "edifact",
          messageType: i === 3 ? "INVOIC" : "ORDERS",
          messageVersion: "D.96A",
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
      }
    });
    const search = (await screen.findByRole("searchbox")) as HTMLInputElement;
    await user.type(search, "epicerie");
    await waitFor(() => expect(lines("Endpoints")).toBe(1));
    expect(screen.getByRole("rowheader", { name: "endpoint-7" })).toBeTruthy();
    await user.clear(search);
    await user.type(search, "the erp");
    expect(await screen.findByRole("rowheader", { name: "endpoint-20" })).toBeTruthy();

    await user.click(screen.getByRole("link", { name: "Flows" }));
    // The page before stays until the next one is loaded.
    await screen.findByRole("heading", { level: 1, name: "Flows" });
    await user.type(await screen.findByRole("searchbox"), "invoic retailer");
    await waitFor(() => expect(lines("Flows")).toBe(1));
    expect(screen.getByRole("rowheader", { name: "flow 3" })).toBeTruthy();
  }, 20_000);

  it("leaves a short list without a filter", async () => {
    await open("/partners", (api) => partners(api, 3));
    await screen.findByRole("rowheader", { name: "Retailer 1" });
    expect(screen.queryByRole("searchbox")).toBeNull();
  });
});
