import { ApiError } from "@libredi/api-client";
import { createMemoryHistory, type RouterHistory } from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.tsx";
import { localDay } from "./local-midnight.ts";
import { retries, retryDelay } from "./retry.ts";
import { environmentSearch, messagesSearch, parseSearch, stringifySearch } from "./search.ts";
import type { ApiToken } from "./session.tsx";
import { fakeApi } from "./test-api.ts";

/* What an operator finds again: the filters in the address, and what moves without a reload. */

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const stamp = { createdAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-01T10:00:00.000Z" };
type Api = ReturnType<typeof fakeApi>;

async function open(
  address: string,
  prepare: (api: Api) => void = () => {},
  role: "viewer" | "operator" | "admin" = "viewer",
  environments?: ApiToken["environments"],
): Promise<{ api: Api; user: ReturnType<typeof userEvent.setup>; history: RouterHistory }> {
  const api = fakeApi();
  for (const [id, name, environment] of [
    ["17", "Retailer", "production"],
    ["18", "Bakery", "test"],
  ] as const) {
    api.config.partners.push({ id, name, environment, active: true, identifiers: [], ...stamp });
  }
  prepare(api);
  const history = createMemoryHistory({ initialEntries: [address] });
  render(<App baseUrl="/api" fetch={api.fetch} history={history} language="en" />);
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("API token"), api.add("someone", role, environments));
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  return { api, user, history };
}
const lists = (api: Api) => api.calls.filter((call) => call.startsWith("GET /api/messages?"));

describe("the address of a list", () => {
  it("is written and read as plain text, whatever the value looks like", () => {
    const search = { environment: "production", partner: "17", q: "a&b=é 12" };
    expect(stringifySearch(search)).toBe("?environment=production&partner=17&q=a%26b%3D%C3%A9+12");
    expect(parseSearch(stringifySearch(search))).toEqual(search);
    expect(stringifySearch({ state: undefined, q: "" })).toBe("");
  });

  it("keeps the filters it knows, and ignores the rest", () => {
    expect(
      messagesSearch({
        environment: "staging",
        state: "failed",
        partner: "17",
        from: "2026-13-01",
        to: "2026-12-01",
        q: "x".repeat(201),
        other: "1",
      }),
    ).toEqual({ state: "failed", partner: "17", to: "2026-12-01" });
    // A day that does not exist is none, not the one a browser makes of it.
    expect(messagesSearch({ from: "2026-02-31", to: "2028-02-29" })).toEqual({ to: "2028-02-29" });
    expect(environmentSearch({ environment: "production" })).toEqual({ environment: "production" });
  });
});

describe("the filters of the messages", () => {
  const seed = (api: Api) => {
    api.addMessage({ fileName: "ok.edi", environment: "production", partnerId: "17" });
    api.addMessage({
      fileName: "bad.edi",
      environment: "production",
      partnerId: "17",
      state: "failed",
    });
  };

  it("come from the address, go to it, and are found again on the way back from a message", async () => {
    const { api, user, history } = await open(
      "/messages?environment=production&state=failed&partner=17",
      seed,
    );
    await user.click(await screen.findByRole("link", { name: "bad.edi" }));
    expect(lists(api)).toEqual([
      "GET /api/messages?environment=production&limit=50&state=failed&partnerId=17",
    ]);
    await user.click(await screen.findByRole("link", { name: "Back to the messages" }));
    await screen.findByRole("link", { name: "bad.edi" });
    expect(history.location.href).toBe("/messages?environment=production&state=failed&partner=17");
    expect((screen.getByLabelText("State") as HTMLSelectElement).value).toBe("failed");
    await waitFor(() =>
      expect((screen.getByLabelText("Partner") as HTMLSelectElement).value).toBe("17"),
    );

    await user.selectOptions(screen.getByLabelText("State"), "");
    await user.type(screen.getByLabelText("File name, or start of a message id"), " ok ");
    await user.click(screen.getByRole("button", { name: "Show" }));
    await waitFor(() =>
      expect(history.location.href).toBe("/messages?environment=production&partner=17&q=ok"),
    );
    // The browser's own way back is the list before.
    history.back();
    await waitFor(() =>
      expect((screen.getByLabelText("State") as HTMLSelectElement).value).toBe("failed"),
    );
    // The link of the navigation is the whole list again.
    await user.click(screen.getByRole("link", { name: "Messages" }));
    await waitFor(() => expect(history.location.href).toBe("/messages"));
    expect((screen.getByLabelText("State") as HTMLSelectElement).value).toBe("");
  });

  it("start from nothing for the next person who signs in", async () => {
    const { api, user } = await open("/messages?environment=production&q=bad", seed);
    await user.click(await screen.findByRole("link", { name: "bad.edi" }));
    const before = await screen.findByRole("link", { name: "Back to the messages" });
    expect(before.getAttribute("href")).toBe("/messages?environment=production&q=bad");
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    await user.type(await screen.findByLabelText("API token"), api.add("next", "viewer"));
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    const back = await screen.findByRole("link", { name: "Back to the messages" });
    expect(back.getAttribute("href")).toBe("/messages");
  });

  it("leave behind the messages selected for a replay, on the way back too", async () => {
    const { api, user, history } = await open(
      "/messages?state=failed",
      (given) => {
        given.addMessage({ fileName: "bad.edi", state: "failed" });
      },
      "operator",
    );
    const box = () => screen.findByRole("checkbox", { name: "Select bad.edi" });
    await user.click(screen.getByRole("link", { name: "Messages" }));
    await waitFor(() => expect(lists(api)).toHaveLength(2));
    await user.click(await box());
    expect(((await box()) as HTMLInputElement).checked).toBe(true);
    history.back();
    await waitFor(() => expect(history.location.href).toBe("/messages?state=failed"));
    await waitFor(async () => expect(((await box()) as HTMLInputElement).checked).toBe(false));
    expect(screen.getByText("Selected: 0 of 100 at most per replay.")).toBeTruthy();
  });

  it("reads the list again when the same filters are asked for, for what came since", async () => {
    const { api, user } = await open("/messages");
    await screen.findByText("No message matches these filters.");
    api.addMessage({ fileName: "late.edi" });
    await user.click(screen.getByRole("button", { name: "Show" }));
    expect(await screen.findByRole("link", { name: "late.edi" })).toBeTruthy();
  });

  it("shows the environment of the token when the address names another", async () => {
    const { api } = await open("/messages?environment=production", seed, "operator", ["test"]);
    await screen.findByText("No message matches these filters.");
    expect(lists(api)).toEqual(["GET /api/messages?environment=test&limit=50"]);
  });
});

describe("a message the worker has in hand", () => {
  it("shows its new state and its history without a reload, and is left alone once it ended", async () => {
    let id = "";
    const { api, user } = await open("/messages", (given) => {
      id = given.addMessage({ fileName: "orders.edi", state: "parsed", endpointId: "9" });
      given.config.endpoints.push({
        id: "9",
        environment: "test",
        partnerId: "18",
        name: "bakery-sftp",
        kind: "sftp-folder",
        settings: {},
        enabled: true,
        ...stamp,
      });
    });
    await user.click(await screen.findByRole("link", { name: "orders.edi" }));
    expect((await screen.findByText("Parsed", { selector: "dd" })).textContent).toBe("Parsed");
    expect((await screen.findByText("bakery-sftp")).tagName).toBe("DD");
    const message = api.messages.find((item) => item.id === id);
    Object.assign(message as object, { state: "delivered" });
    const histories = () => api.calls.filter((call) => call.endsWith("/history")).length;
    expect(histories()).toBe(1);
    expect(
      await screen.findByText("Delivered", { selector: "dd" }, { timeout: 5_000 }),
    ).toBeTruthy();
    await waitFor(() => expect(histories()).toBe(2));
    const reads = () => api.calls.filter((call) => call === `GET /api/messages/${id}`).length;
    const ended = reads();
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    expect(reads()).toBe(ended);
  }, 15_000);
});

describe("the dashboard at night", () => {
  const incident = (environment: string, number: number, acknowledged: boolean) => ({
    environment,
    item: {
      incident: String(number).repeat(64),
      kind: "failed" as const,
      messageId: `0195f000-0000-7000-8000-00000000000${number}`,
      fileName: "orders.edi",
      partner: "Retailer",
      state: "failed",
      since: "2026-12-12T08:00:00.000Z",
      error: null,
      acknowledged: acknowledged
        ? { at: "2026-12-12T09:30:00.000Z", tokenId: "0".repeat(16), note: null }
        : null,
    },
  });

  it("says first what waits in each environment, production before test, and leads to it", async () => {
    const { user, history } = await open("/", (api) => {
      api.config.incidents.push(
        incident("production", 1, false),
        incident("production", 2, false),
        incident("production", 3, true),
      );
    });
    const waiting = await screen.findByRole("region", { name: "What waits for a person" });
    await within(waiting).findByText("Test: no message waits.");
    expect(within(waiting).getAllByRole("listitem")[0]?.textContent).toBe(
      "Production: to take in hand: 2; acknowledged already: 1. See the alerts (Production)",
    );
    await user.click(within(waiting).getByRole("link", { name: "See the alerts (Production)" }));
    await screen.findByRole("heading", { level: 1, name: "Alerts" });
    expect(history.location.href).toBe("/alerts?environment=production");
    await user.selectOptions(screen.getByLabelText("Environment"), "test");
    await waitFor(() => expect(history.location.href).toBe("/alerts?environment=test"));
  });

  it("leads from a count to its messages", async () => {
    const { user, history } = await open("/", (api) => {
      api.addMessage({ fileName: "bad.edi", partnerId: "18", state: "failed" });
      api.addMessage({ fileName: "erp.csv", direction: "outbound", state: "failed" });
    });
    await user.click(
      await screen.findByRole("link", { name: "1, Failed, Bakery: show the messages" }),
    );
    expect(await screen.findByRole("link", { name: "bad.edi" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "erp.csv" })).toBeNull();
    const from = localDay("2026-10-25T10:00:00.000Z");
    expect(history.location.href).toBe(
      `/messages?environment=test&partner=18&state=failed&from=${from}`,
    );
  });
});

describe("an error at night", () => {
  it("waits as long as it is asked when there are too many requests, then shows the page", async () => {
    const api = fakeApi();
    api.config.partners.push({
      id: "1",
      environment: "test",
      name: "Bakery",
      active: true,
      identifiers: [],
      ...stamp,
    });
    let refused = 0;
    const limited = (async (input: string, init?: RequestInit) => {
      if (String(input).endsWith("/partners") && refused < 2) {
        refused += 1;
        return new Response("Too many requests", { status: 429, headers: { "retry-after": "0" } });
      }
      return api.fetch(input, init);
    }) as typeof globalThis.fetch;
    const history = createMemoryHistory({ initialEntries: ["/partners"] });
    render(<App baseUrl="/api" fetch={limited} history={history} language="en" />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("API token"), api.add("reader", "viewer"));
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(
      await screen.findByRole("rowheader", { name: "Bakery" }, { timeout: 8_000 }),
    ).toBeTruthy();
    expect(refused).toBe(2);
  }, 15_000);

  it("retries what a wait can change, and no longer than a person would wait", () => {
    const answer = (status: number, seconds?: number) =>
      new ApiError("…", status, undefined, undefined, undefined, seconds);
    expect([0, 1, 2].map((count) => retries(count, answer(503)))).toEqual([true, true, false]);
    expect([0, 2, 3].map((count) => retries(count, answer(429, 5)))).toEqual([true, true, false]);
    expect(retries(0, answer(429, 3_600))).toBe(false);
    expect(retries(0, answer(409))).toBe(false);
    expect([0, 1].map((random) => retryDelay(0, answer(429, 5), random))).toEqual([5_000, 7_500]);
    expect([0, 1, 2].map((count) => retryDelay(count, answer(500), 0))).toEqual([
      1_000, 2_000, 4_000,
    ]);
    // Neither an hour asked by an api in trouble, nor no wait at all.
    expect(retryDelay(0, answer(503, 3_600), 0)).toBe(30_000);
    expect(retryDelay(0, answer(429, 0), 0)).toBe(1_000);
  });

  it("says in a form which of its lists did not come", async () => {
    const { api, user } = await open("/flows", () => {}, "admin");
    await screen.findByText("No flow in this environment.");
    api.setFailing(400);
    await user.click(screen.getByRole("link", { name: "Endpoints" }));
    await screen.findAllByRole("alert");
    await user.click(screen.getByRole("link", { name: "Flows" }));
    await user.click(await screen.findByRole("button", { name: "New flow" }));
    const form = screen.getByRole("form", { name: "New flow" });
    expect(await within(form).findByText(/^The mappings could not be loaded\./)).toBeTruthy();
    expect(await within(form).findByText(/^The endpoints could not be loaded\./)).toBeTruthy();
  });

  it("gives the id of the request of an api in trouble, and says when nothing answers", async () => {
    const { api, user } = await open("/partners");
    await screen.findByRole("rowheader", { name: "Bakery" });
    // The next list answers 503 with the id the log lines of the api have.
    api.setFailing(503);
    await user.selectOptions(screen.getByLabelText("Environment"), "production");
    const alert = await screen.findByRole("alert", {}, { timeout: 10_000 });
    expect(alert.textContent).toContain("Request fake-request");
    // A refusal says why: its request is of no use to anyone.
    api.setFailing(403);
    await user.click(screen.getByRole("link", { name: "Endpoints" }));
    await screen.findByText(/^The endpoints could not be loaded\./);
    expect(screen.queryByText(/fake-request/)).toBeNull();
  }, 15_000);
});
