import { createMemoryHistory, type RouterHistory } from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.tsx";
import { parseMapping } from "./features/mappings/document.ts";
import type { ApiToken } from "./session.tsx";
import { fakeApi } from "./test-api.ts";

/* What an operator lost or misread in the console (#686, #688, #689), one test each. */

afterEach(() => vi.restoreAllMocks());

const stamp = { createdAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-01T10:00:00.000Z" };
type Api = ReturnType<typeof fakeApi>;

interface Options {
  readonly role?: "viewer" | "operator" | "admin";
  readonly environments?: ApiToken["environments"];
  readonly remember?: boolean;
  /** Answers instead of the api when it gives something. */
  readonly answer?: (call: string) => Response | Error | undefined;
}

async function open(
  address: string,
  prepare: (api: Api) => void = () => {},
  options: Options = {},
) {
  const api = fakeApi();
  for (const [id, name, latestVersion] of [
    ["7", "orders in", 3],
    ["8", "other", 1],
  ] as const) {
    api.config.mappings.push({ id, name, latestVersion, createdAt: stamp.createdAt });
  }
  prepare(api);
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const given = options.answer?.(`${init?.method ?? "GET"} ${String(input)}`);
    const answer = await api.fetch(input, init);
    if (given instanceof Error) throw given;
    return given ?? answer;
  }) as typeof globalThis.fetch;
  const history: RouterHistory = createMemoryHistory({ initialEntries: [address] });
  render(<App baseUrl="/api" fetch={fetch} history={history} language="en" />);
  const user = userEvent.setup();
  const token = api.add("someone", options.role ?? "admin", options.environments);
  await user.type(screen.getByLabelText("API token"), token);
  if (options.remember === true) await user.click(screen.getByRole("checkbox"));
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  return { api, user, history };
}
const environment = async () =>
  ((await screen.findByLabelText("Environment")) as HTMLSelectElement).value;

describe("the environment (#689)", () => {
  it("of a link to the alerts is the one of the next pages too", async () => {
    const { user } = await open("/alerts?environment=production");
    await screen.findByRole("heading", { level: 1, name: "Alerts" });
    await user.click(screen.getByRole("link", { name: "Endpoints" }));
    await screen.findByRole("heading", { level: 1, name: "Endpoints" });
    expect(await environment()).toBe("production");
  });

  it("chosen on a page is the one of the next pages, and of the way back from a message", async () => {
    const { user } = await open("/partners", (api) => {
      api.addMessage({ fileName: "prod.edi", environment: "production" });
    });
    await user.selectOptions(await screen.findByLabelText("Environment"), "production");
    await user.click(screen.getByRole("link", { name: "Endpoints" }));
    await screen.findByRole("heading", { level: 1, name: "Endpoints" });
    expect(await environment()).toBe("production");
    await user.click(screen.getByRole("link", { name: "Messages" }));
    await user.click(await screen.findByRole("link", { name: "prod.edi" }));
    await user.click(await screen.findByRole("link", { name: "Back to the messages" }));
    expect(await screen.findByRole("link", { name: "prod.edi" })).toBeTruthy();
    expect(await environment()).toBe("production");
  });
});

describe("a list that cannot be read again (#689)", () => {
  it("stays, with what was loaded and chosen in it, and says that it may be out of date", async () => {
    let failing = false;
    const { user } = await open(
      "/messages",
      (api) => {
        for (let i = 0; i < 60; i++) api.addMessage({ state: "failed" });
      },
      {
        answer: (call) =>
          failing && call.includes("/messages?")
            ? new Response("{}", { status: 400, headers: { "content-type": "application/json" } })
            : undefined,
      },
    );
    await screen.findByText("Messages shown: 50.");
    await user.click(screen.getByRole("checkbox", { name: "Select file-60.edi" }));
    failing = true;
    await user.click(screen.getByRole("button", { name: "Show more" }));
    const notice = await screen.findByRole("alert");
    expect(notice.textContent).toContain("This could not be read again");
    expect(screen.getByText("Messages shown: 50.")).toBeTruthy();
    expect(screen.getByText("Selected: 1 of 100 at most per replay.")).toBeTruthy();
  });
});

describe("a replay whose answer is lost (#686)", () => {
  const lost = () => new TypeError("Failed to fetch");

  it("in bulk: says that the outcome is not known, and sends the same order with the same key", async () => {
    let cut = true;
    const { api, user } = await open(
      "/messages",
      (given) => {
        given.addMessage({ fileName: "a.edi", state: "failed" });
        given.addMessage({ fileName: "b.edi", state: "failed" });
      },
      { answer: (call) => (cut && call.startsWith("POST") ? lost() : undefined) },
    );
    const review = async () => {
      await user.click(await screen.findByRole("button", { name: /^Review the replay/ }));
      await user.click(screen.getByRole("button", { name: /^Replay now/ }));
    };
    await user.click(await screen.findByRole("checkbox", { name: "Select a.edi" }));
    await review();
    expect(await screen.findByText(/^The outcome is not known/)).toBeTruthy();
    // Cancelled and reviewed again: the same order, so the same key.
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await review();
    await waitFor(() => expect(api.bulkReplays).toHaveLength(2));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    // Another selection is another order.
    await user.click(screen.getByRole("checkbox", { name: "Select b.edi" }));
    cut = false;
    await review();
    await screen.findByText(/^Replayed: /);
    const keys = api.bulkReplays.map(({ key }) => key);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it("in bulk: the same order keeps its key after a look at another list, where it is not sent", async () => {
    let cut = true;
    const { api, user } = await open(
      "/messages?state=failed",
      (given) => {
        given.addMessage({ fileName: "a.edi", state: "failed" });
        given.addMessage({ fileName: "b.edi", state: "delivered" });
      },
      { answer: (call) => (cut && call.startsWith("POST") ? lost() : undefined) },
    );
    const show = async (state: string, file: string) => {
      await user.selectOptions(screen.getByLabelText("State"), state);
      await user.click(screen.getByRole("button", { name: "Show" }));
      await user.click(await screen.findByRole("checkbox", { name: `Select ${file}` }));
    };
    await user.click(await screen.findByRole("checkbox", { name: "Select a.edi" }));
    await user.click(screen.getByRole("button", { name: /^Review the replay/ }));
    // What would be sent is named.
    const files = screen.getByText("The files").closest("details") as HTMLElement;
    expect(
      within(files)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["a.edi"]);
    await user.click(screen.getByRole("button", { name: /^Replay now/ }));
    expect(await screen.findByText(/^The outcome is not known/)).toBeTruthy();

    await show("Delivered", "b.edi");
    // The confirmation of the other list is gone with it.
    expect(screen.queryByRole("button", { name: /^Replay now/ })).toBeNull();
    await show("Failed", "a.edi");
    cut = false;
    await user.click(screen.getByRole("button", { name: /^Review the replay/ }));
    await user.click(screen.getByRole("button", { name: /^Replay now/ }));
    await screen.findByText(/^Replayed: /);
    expect(api.bulkReplays).toHaveLength(2);
    expect(api.bulkReplays[1]?.key).toBe(api.bulkReplays[0]?.key);
  }, 20_000);

  it("of one message: the same order keeps its key after a look at the list, until it is known", async () => {
    let cut = true;
    const { api, user } = await open(
      "/messages",
      (given) => {
        given.addMessage({ fileName: "a.edi", state: "failed" });
      },
      { answer: (call) => (cut && call.startsWith("POST") ? lost() : undefined) },
    );
    for (const _time of [1, 2, 3]) {
      // The first one, under its replays, which have its name.
      const links = await screen.findAllByRole("link", { name: "a.edi" });
      await user.click(links.at(-1) as HTMLElement);
      await user.click(await screen.findByRole("button", { name: "Replay in test" }));
      if (cut) await screen.findByText(/^The outcome is not known/);
      else await screen.findAllByText(/^Replayed as a new message:/);
      // The third time, someone wants it once more.
      cut = false;
      await user.click(screen.getByRole("link", { name: "Messages" }));
    }
    const keys = api.replays.map(({ key }) => key);
    expect(keys).toHaveLength(3);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  }, 20_000);

  it("is forgotten once the api answered, also when nobody was there to read it", async () => {
    let answer: () => void = () => {};
    const { api, user } = await open("/messages?state=failed", (given) => {
      given.addMessage({ fileName: "a.edi", state: "failed" });
      const { fetch } = given;
      given.fetch = (async (input: string, init?: RequestInit) => {
        const done = await fetch(input, init);
        if (init?.method === "POST") {
          await new Promise<void>((resolve) => {
            answer = resolve;
          });
        }
        return done;
      }) as typeof given.fetch;
    });
    const replay = async () => {
      await user.click(await screen.findByRole("checkbox", { name: "Select a.edi" }));
      await user.click(screen.getByRole("button", { name: /^Review the replay/ }));
      await user.click(screen.getByRole("button", { name: /^Replay now/ }));
    };
    const show = async (state: string) => {
      await user.selectOptions(screen.getByLabelText("State"), state);
      await user.click(screen.getByRole("button", { name: "Show" }));
    };
    await replay();
    await waitFor(() => expect(api.bulkReplays).toHaveLength(1));
    await show("Delivered");
    await waitFor(() => expect(screen.queryByRole("button", { name: /^Replay now/ })).toBeNull());
    answer();
    await show("Failed");
    await replay();
    await waitFor(() => expect(api.bulkReplays).toHaveLength(2));
    // Asked on purpose, after an answer: another replay.
    expect(api.bulkReplays[1]?.key).not.toBe(api.bulkReplays[0]?.key);
    answer();
  }, 20_000);

  it("is that of the click, when another version is chosen meanwhile", async () => {
    let answer: () => void = () => {};
    const { api, user } = await open("/messages", (given) => {
      given.addMessage({ fileName: "a.edi", state: "failed" });
      const { fetch } = given;
      given.fetch = (async (input: string, init?: RequestInit) => {
        const done = await fetch(input, init);
        if (init?.method === "POST") {
          await new Promise<void>((resolve) => {
            answer = resolve;
          });
        }
        return done;
      }) as typeof given.fetch;
    });
    const openFirst = async () =>
      user.click((await screen.findAllByRole("link", { name: "a.edi" })).at(-1) as HTMLElement);
    await openFirst();
    await user.click(await screen.findByRole("button", { name: "Replay in test" }));
    await waitFor(() => expect(api.replays).toHaveLength(1));
    await user.click(screen.getByLabelText("A version I choose"));
    answer();
    await screen.findAllByText(/^Replayed as a new message:/);
    await user.click(screen.getByRole("link", { name: "Messages" }));
    await openFirst();
    await user.click(await screen.findByRole("button", { name: "Replay in test" }));
    await waitFor(() => expect(api.replays).toHaveLength(2));
    expect(api.replays[1]?.key).not.toBe(api.replays[0]?.key);
    answer();
  }, 20_000);

  it("of one message: another version is another replay, and the same one is not made twice", async () => {
    let cut = true;
    const { api, user } = await open(
      "/messages",
      (given) => {
        given.addMessage({ fileName: "a.edi", state: "failed" });
      },
      { answer: (call) => (cut && call.startsWith("POST") ? lost() : undefined) },
    );
    await user.click(await screen.findByRole("link", { name: "a.edi" }));
    const send = async () =>
      user.click(await screen.findByRole("button", { name: "Replay in test" }));
    await send();
    expect(await screen.findByText(/^The outcome is not known/)).toBeTruthy();
    await send();
    await waitFor(() => expect(api.replays).toHaveLength(2));
    cut = false;
    await user.click(screen.getByLabelText("A version I choose"));
    await user.selectOptions(await screen.findByLabelText("Mapping"), "orders in");
    await send();
    await waitFor(() => expect(api.replays).toHaveLength(3));
    const keys = api.replays.map(({ key }) => key);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });
});

describe("the promotion of a flow", () => {
  const promotable = (enabled: boolean) => (api: Api) => {
    api.config.partners.push({
      id: "1",
      environment: "test",
      name: "Retailer",
      active: true,
      identifiers: [],
      ...stamp,
    });
    api.config.flows.push({
      id: "10",
      environment: "test",
      partnerId: "1",
      name: "Orders",
      direction: "inbound",
      syntax: "edifact",
      messageType: "ORDERS",
      messageVersion: "D.96A",
      associationCode: "",
      sourceEndpointId: null,
      destinationEndpointId: null,
      validation: "strict",
      acknowledgement: "none",
      settings: {},
      enabled,
      mappings: [],
      ...stamp,
    });
  };
  const partnerOf = (api: Api) => {
    const [partner] = api.config.partners;
    if (partner === undefined) throw new Error("no partner");
    return partner;
  };
  const promote = async (user: ReturnType<typeof userEvent.setup>) => {
    await screen.findByText(/^Every fixture passes/);
    await user.click(screen.getByRole("button", { name: "Promote to production" }));
  };

  it("says before and after that a disabled flow is disabled in production", async () => {
    const confirm = vi.spyOn(globalThis, "confirm").mockReturnValue(true);
    const { user } = await open("/flows/10/promotion", promotable(false));
    expect(await screen.findByText(/^This flow is disabled in test/)).toBeTruthy();
    await promote(user);
    expect(confirm.mock.calls[0]?.[0]).toMatch(/it is disabled in production too/);
    expect(await screen.findByText(/^Promoted, disabled: /)).toBeTruthy();
  });

  it("does not say it of a flow that runs in production, which goes on (#736)", async () => {
    const confirm = vi.spyOn(globalThis, "confirm").mockReturnValue(true);
    const { user } = await open("/flows/10/promotion", (api) => {
      promotable(false)(api);
      const [flow] = api.config.flows;
      if (flow === undefined) throw new Error("no flow");
      api.config.partners.push({ ...partnerOf(api), id: "2", environment: "production" });
      const running = { id: "20", partnerId: "2", environment: "production", enabled: true };
      api.config.flows.push({ ...flow, ...running });
    });
    await promote(user);
    expect(screen.queryByText(/^This flow is disabled in test/)).toBeNull();
    expect(confirm.mock.calls[0]?.[0]).toMatch(/^Promote “.*” to production\?/);
  });

  it("lets whoever signs see every setting that changes, however many", async () => {
    const settings = (width: number) => ({
      format: Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`f${i}`, width])),
    });
    const { user } = await open("/flows/10/promotion", (api) => {
      promotable(true)(api);
      const flow = api.config.flows[0];
      if (flow === undefined) throw new Error("no flow");
      flow.settings = settings(2);
      api.config.partners.push({ ...partnerOf(api), id: "2", environment: "production" });
      api.config.flows.push({
        ...flow,
        id: "20",
        partnerId: "2",
        environment: "production",
        settings: settings(1),
      });
    });
    const table = await screen.findByRole("table", {
      name: "Differences between test and production",
    });
    const rows = () => within(table).getAllByRole("rowheader").length;
    expect(rows()).toBe(200);
    await user.click(screen.getByRole("button", { name: "Show all 256 changes" }));
    expect(rows()).toBe(256);
    expect(document.activeElement?.textContent).toBe("All 256 changes are shown.");
  });

  it("whose answer is lost is not said to have failed, and production is read again", async () => {
    vi.spyOn(globalThis, "confirm").mockReturnValue(true);
    const { user } = await open("/flows/10/promotion", promotable(true), {
      answer: (call) =>
        call.startsWith("POST") && call.endsWith("/promotion")
          ? new TypeError("Failed to fetch")
          : undefined,
    });
    expect(screen.queryByText(/^This flow is disabled in test/)).toBeNull();
    await promote(user);
    expect(await screen.findByText(/^The outcome of the promotion is not known/)).toBeTruthy();
    // The api had done it: the page now compares with what production has.
    expect(
      await screen.findByText("Production already has this flow as it is in test."),
    ).toBeTruthy();
  });
});

describe("the review before a promotion (#688)", () => {
  it.each([
    ["production", "versions/2"],
    ["test", "versions/3"],
  ])("does not let pass a version of %s that could not be loaded", async (_side, broken) => {
    const flow = {
      partnerId: "1",
      name: "Orders",
      direction: "inbound" as const,
      syntax: "edifact" as const,
      messageType: "ORDERS",
      messageVersion: "D.96A",
      associationCode: "",
      sourceEndpointId: null,
      destinationEndpointId: null,
      validation: "strict" as const,
      acknowledgement: "none" as const,
      settings: {},
      enabled: true,
      ...stamp,
    };
    await open(
      "/flows/10/promotion",
      (api) => {
        for (const [id, where, version] of [
          ["10", "test", 3],
          ["20", "production", 2],
        ] as const) {
          const mappings = [{ mappingId: "7", version }];
          api.config.flows.push({ ...flow, id, environment: where, mappings });
          api.config.versions.set(`7@${version}`, { fields: { a: { expression: "a" } } });
        }
      },
      {
        answer: (call) =>
          call.endsWith(broken)
            ? new Response("{}", { status: 404, headers: { "content-type": "application/json" } })
            : undefined,
      },
    );
    expect(
      await screen.findByText(/^A version of this mapping could not be loaded: what changes/),
    ).toBeTruthy();
    await screen.findByText(/^Every fixture passes/);
    const promote = screen.getByRole("button", { name: "Promote to production" });
    expect((promote as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText("Added")).toBeNull();
  });
});

describe("the smaller slips (#689)", () => {
  it("an administrator of production only creates a token of production", async () => {
    const { api, user } = await open("/tokens", () => {}, { environments: ["production"] });
    await user.type(await screen.findByLabelText("Name"), "erp");
    await user.click(screen.getByRole("button", { name: "Create" }));
    await screen.findByRole("heading", { name: "Token created" });
    const row = await screen.findByRole("rowheader", { name: "erp" });
    expect(within(row.closest("tr") as HTMLElement).getByText("Production")).toBeTruthy();
    expect(api.calls.filter((call) => call.startsWith("POST"))).toHaveLength(1);
  });

  it("signing out in a tab signs out the others that had the token of the device", async () => {
    await open("/partners", () => {}, { remember: true });
    await screen.findByRole("heading", { level: 1, name: "Partners" });
    const saved = localStorage.getItem("libredi.token");
    expect(saved).not.toBeNull();
    // What the browser tells this tab after another one wrote or removed the token.
    const removed = () =>
      globalThis.dispatchEvent(
        new StorageEvent("storage", { key: "libredi.token", oldValue: saved, newValue: null }),
      );
    // A sign-in in another tab removes the token, and has written its own when this one hears of it.
    const other = JSON.stringify({ token: "libredi_other", expiresAt: "2099-01-01T00:00:00.000Z" });
    localStorage.setItem("libredi.token", other);
    removed();
    expect(screen.getByRole("heading", { level: 1, name: "Partners" })).toBeTruthy();
    expect(localStorage.getItem("libredi.token")).toBe(other);
    localStorage.removeItem("libredi.token");
    removed();
    expect(await screen.findByLabelText("API token")).toBeTruthy();
  });

  it("a tab that has a token of its own stays signed in when the one of the device goes", async () => {
    await open("/partners");
    await screen.findByRole("heading", { level: 1, name: "Partners" });
    globalThis.dispatchEvent(
      new StorageEvent("storage", { key: "libredi.token", oldValue: "{}", newValue: null }),
    );
    expect(screen.getByRole("heading", { level: 1, name: "Partners" })).toBeTruthy();
  });

  it("a token of one tab is signed in and out without the one of the device", async () => {
    // Remembered by someone else since this tab was opened: it has none yet.
    const other = JSON.stringify({ token: "libredi_other", expiresAt: "2099-01-01T00:00:00.000Z" });
    const api = fakeApi();
    const history = createMemoryHistory({ initialEntries: ["/partners"] });
    render(<App baseUrl="/api" fetch={api.fetch} history={history} language="en" />);
    localStorage.setItem("libredi.token", other);
    const user = userEvent.setup();
    const token = api.add("night desk", "operator");
    await user.type(screen.getByLabelText("API token"), token);
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByRole("heading", { level: 1, name: "Partners" });
    expect(sessionStorage.getItem("libredi.token")).toBe(token);
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    await screen.findByLabelText("API token");
    expect(sessionStorage.getItem("libredi.token")).toBeNull();
    expect(localStorage.getItem("libredi.token")).toBe(other);
  });

  it("an expression that YAML takes for an alias is said, not a crash", () => {
    const read = parseMapping("fields:\n  a: { expression: *.quantity }\n");
    expect(read.ok).toBe(false);
    expect(read.ok ? "" : read.message).toMatch(/alias/i);
  });

  it("an incident is acknowledged by a name, and the times say their zone", async () => {
    await open("/alerts", (api) => {
      api.add("night desk", "operator");
      api.config.incidents.push({
        environment: "production",
        item: {
          incident: "d".repeat(64),
          kind: "failed",
          messageId: "0195f000-0000-7000-8000-000000000001",
          fileName: "orders.edi",
          partner: "Retailer",
          state: "failed",
          since: "2026-12-12T08:00:00.000Z",
          error: null,
          acknowledged: {
            at: "2026-12-12T09:30:00.000Z",
            tokenId: "0000000000000001",
            note: null,
          },
        },
      });
    });
    expect(await screen.findByText(/^Acknowledged by night desk on /)).toBeTruthy();
    const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
    expect(screen.getByText(`The times are those of this browser (${timeZone}).`)).toBeTruthy();
  });

  it("the documents say when the list is cut", async () => {
    const { user } = await open("/messages", (api) => {
      const id = api.addMessage({ fileName: "many.edi", state: "delivered" });
      api.histories.set(id, {
        documents: Array.from({ length: 1_000 }, (_, position) => ({
          position,
          reference: String(position),
          messageType: "ORDERS",
          messageVersion: "D.96A",
          edifact: null,
          canonical: null,
        })),
      });
    });
    await user.click(await screen.findByRole("link", { name: "many.edi" }));
    await user.click(await screen.findByRole("tab", { name: "Documents" }));
    expect(await screen.findByText(/^The first 1,000 documents are listed/)).toBeTruthy();
  }, 20_000);

  it("a page that stops on an error says so, and the rest of the console goes on", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { user } = await open("/partners", (api) => {
      // Nothing the api may answer: a partner without its identifiers.
      api.config.partners.push({ id: "1", environment: "test", name: "x" } as never);
    });
    expect(await screen.findByText(/^This page stopped on an error/)).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1, name: "Something went wrong" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Load the page again" })).toBeTruthy();
    await user.click(screen.getByRole("link", { name: "Endpoints" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Endpoints" })).toBeTruthy();
  });
});
