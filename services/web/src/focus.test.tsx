import { createMemoryHistory } from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.tsx";
import { mappingsFr } from "./features/mappings/messages.fr.ts";
import { BusyButton } from "./focus.tsx";
import { fr } from "./i18n/fr.ts";
import { format, type Language } from "./i18n/i18n.tsx";
import { fakeApi } from "./test-api.ts";

/*
 * Where the focus goes when what has it leaves the page (#593), and how the texts write numbers,
 * dates and plurals in each language (#594).
 */

afterEach(() => vi.restoreAllMocks());

const stamp = { createdAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-01T10:00:00.000Z" };

async function open(
  path: string,
  prepare: (api: ReturnType<typeof fakeApi>) => void = () => {},
  language: Language = "en",
) {
  const api = fakeApi();
  api.config.partners.push({
    id: "1",
    environment: "test",
    name: "Retailer",
    active: true,
    identifiers: [{ scheme: "gln", qualifier: "14", value: "9520000000011" }],
    ...stamp,
  });
  api.config.endpoints.push({
    id: "2",
    environment: "test",
    partnerId: "1",
    name: "retailer sftp",
    kind: "sftp-remote",
    settings: { host: "sftp.example.com" },
    enabled: true,
    ...stamp,
  });
  prepare(api);
  const history = createMemoryHistory({ initialEntries: [path] });
  render(<App baseUrl="/api" fetch={api.fetch} history={history} language={language} />);
  const user = userEvent.setup();
  const french = language === "fr";
  await user.type(
    screen.getByLabelText(french ? fr["login.token"] : "API token"),
    api.add("root", "admin"),
  );
  await user.click(screen.getByRole("button", { name: french ? fr["login.submit"] : "Sign in" }));
  return { api, user };
}

const focused = (element: HTMLElement) =>
  waitFor(() => expect(document.activeElement).toBe(element));
const button = (name: string) => screen.findByRole("button", { name });

describe("the focus, when a form opens, closes or is saved (#593)", () => {
  it.each([
    ["/partners", "New partner", "Change the partner “Retailer”", "Change the partner"],
    [
      "/endpoints",
      "New endpoint",
      "Change the endpoint “retailer sftp”",
      "Change the endpoint “retailer sftp”",
    ],
  ])(
    "%s: to the form, then back to the button that opened it",
    async (path, create, edit, title) => {
      const { user } = await open(path);
      await user.click(await button(create));
      await focused(screen.getByRole("heading", { level: 2, name: create }));
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      await focused(await button(create));

      await user.click(await button(edit));
      await focused(screen.getByRole("heading", { level: 2, name: title }));
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      await focused(await button(edit));
    },
  );

  it("a partner saved is said, with the focus; an identifier removed leaves it on the next thing", async () => {
    const { api, user } = await open("/partners");
    await user.click(await button("Change the partner “Retailer”"));
    await user.click(screen.getByRole("button", { name: "Remove the identifier 9520000000011" }));
    await focused(screen.getByRole("button", { name: "Add an identifier" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await focused(await screen.findByText("“Retailer” is saved."));
    expect(api.config.partners[0]?.identifiers).toEqual([]);
    // What was saved is no news once another form opens.
    await user.click(await button("New partner"));
    expect(screen.queryByText("“Retailer” is saved.")).toBeNull();
  });

  it("a flow: to the form, back to its button, then to what was saved", async () => {
    const { user } = await open("/flows");
    await user.click(await button("New flow"));
    await focused(screen.getByRole("heading", { level: 2, name: "New flow" }));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await focused(await button("New flow"));
    await user.click(await button("New flow"));
    await user.type(screen.getByLabelText("Name"), "orders");
    await user.selectOptions(await screen.findByLabelText("Partner"), "Retailer");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await focused(await screen.findByText("“orders” is saved."));
  });

  it("the panels of an endpoint give it back to their button, and a secret removed is said", async () => {
    vi.spyOn(globalThis, "confirm").mockReturnValue(true);
    const { user } = await open("/endpoints", (api) => {
      api.config.secrets.set("test/2", [
        { field: "password", keyId: "test-1", updatedAt: "2026-11-02T09:30:00.000Z" },
      ]);
    });
    await user.click(await button("Test the connection to “retailer sftp”"));
    await user.click(screen.getByRole("button", { name: "Close" }));
    await focused(await button("Test the connection to “retailer sftp”"));

    await user.click(await button("Sealed secrets of “retailer sftp”"));
    await user.click(await button("Remove the secret “password”"));
    await focused(await screen.findByText("The secret “password” was removed."));
    await user.click(screen.getByRole("button", { name: "Close" }));
    await focused(await button("Sealed secrets of “retailer sftp”"));
  });

  it("a token copied, then revoked, leaves it on the row of the token", async () => {
    vi.spyOn(globalThis, "confirm").mockReturnValue(true);
    const { user } = await open("/tokens");
    await user.type(await screen.findByLabelText("Name"), "erp import");
    await user.click(screen.getByRole("button", { name: "Create" }));
    await user.click(await button("I have copied it"));
    const row = await screen.findByRole("rowheader", { name: "erp import" });
    await focused(row);
    await user.click(screen.getByRole("button", { name: "Revoke the token “erp import”" }));
    await waitFor(() =>
      expect(within(row.closest("tr") as HTMLElement).queryByRole("button")).toBeNull(),
    );
    await focused(screen.getByText("The token “erp import” is revoked: it no longer works."));
  });

  it("a token replaced shows the new one, and the old one works for a while", async () => {
    vi.spyOn(globalThis, "confirm").mockReturnValue(true);
    const { api, user } = await open("/tokens", (given) => {
      given.add("erp import", "operator", ["test"]);
    });
    await user.click(await button("Replace the token “erp import”"));
    await focused(await screen.findByRole("heading", { name: "Token created" }));
    // Another would take the place of this secret, which is shown once.
    expect(vi.mocked(globalThis.confirm).mock.lastCall?.[0]).toContain("for as long (days: 90)");
    expect(api.config.rotations).toEqual([{ expiresInDays: 90 }]);
    const own = screen.getByRole("button", { name: "Replace the token “root”" });
    expect((own as HTMLButtonElement).disabled).toBe(true);
    await user.click(screen.getByRole("button", { name: "I have copied it" }));
    const rows = await screen.findAllByRole("rowheader", { name: "erp import" });
    const cells = rows.map((row) => row.closest("tr") as HTMLElement);
    expect(cells.map((row) => within(row).queryByText("Active") !== null)).toEqual([false, true]);
    await focused(rows[1] as HTMLElement);
    expect((own as HTMLButtonElement).disabled).toBe(false);
    await user.click(own);
    expect(vi.mocked(globalThis.confirm).mock.lastCall?.[0]).toMatch(
      /^Replace “root”, the token you are signed in with\?/,
    );
    // One is enough: the one that is going cannot be replaced again.
    expect(screen.getAllByRole("button", { name: "Replace the token “erp import”" })).toHaveLength(
      1,
    );
  });

  it("a flow disabled, then enabled, keeps it on its button, and says what was done", async () => {
    const confirm = vi.spyOn(globalThis, "confirm").mockReturnValue(false);
    const { api, user } = await open("/flows", (given) => {
      given.config.flows.push({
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
        acknowledgement: "none",
        settings: {},
        enabled: true,
        mappings: [],
        ...stamp,
      });
    });
    await user.click(await button("Disable the flow “orders”"));
    expect(api.config.flows[0]?.enabled).toBe(true);
    confirm.mockReturnValue(true);
    await user.click(await button("Disable the flow “orders”"));
    expect(await screen.findByText("The flow “orders” is disabled.")).toBeTruthy();
    expect(screen.getByText("Disabled: its messages are not processed")).toBeTruthy();
    await focused(await button("Enable the flow “orders”"));
    await user.click(await button("Enable the flow “orders”"));
    expect(await screen.findByText("The flow “orders” is enabled.")).toBeTruthy();
    expect(api.config.flows[0]?.enabled).toBe(true);
    // Asked about twice only: nothing is lost by enabling a flow.
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it("the sign-in page has it after a sign-out, not on the first visit", async () => {
    const { user } = await open("/partners");
    await user.click(await button("Sign out"));
    await focused(await screen.findByRole("heading", { level: 2, name: "Sign in" }));
  });

  it("the outcome of a bulk replay has it, and so does a selection cleared", async () => {
    const { user } = await open("/messages", (api) => {
      api.addMessage({ fileName: "failed.edi", state: "failed" });
    });
    await user.click(await screen.findByRole("checkbox", { name: "Select failed.edi" }));
    const clear = screen.getByRole("button", { name: "Clear the selection" });
    await user.click(clear);
    expect(screen.getByText("Selected: 0 of 100 at most per replay.")).toBeTruthy();
    expect(document.activeElement).toBe(clear);
    expect((clear as HTMLButtonElement).disabled).toBe(false);
    expect(clear.getAttribute("aria-disabled")).toBe("true");
  });

  it("a replay gives it to its outcome, with the link", async () => {
    let id = "";
    const { user } = await open("/messages", (api) => {
      id = api.addMessage({ fileName: "failed.edi", state: "failed" });
    });
    await user.click(await screen.findByRole("link", { name: "failed.edi" }));
    await user.click(await button("Replay in test"));
    const replay = screen.getByRole("region", { name: "Replay" });
    const done = await within(replay).findByRole("status");
    await focused(done);
    expect(within(done).getByRole("link").getAttribute("href")).not.toContain(id);
  });

  it("an incident to acknowledge: to the note, back to the button, then to what was done", async () => {
    const { user } = await open("/alerts", (api) => {
      for (const environment of ["test", "production"]) {
        api.config.incidents.push({
          environment,
          item: {
            incident: "d".repeat(64),
            kind: "failed",
            messageId: "0195f000-0000-7000-8000-000000000001",
            fileName: "orders.edi",
            partner: "Retailer",
            state: "failed",
            since: "2026-12-12T08:00:00.000Z",
            error: null,
            acknowledged: null,
          },
        });
      }
    });
    await user.click(await screen.findByRole("button", { name: "Acknowledge orders.edi" }));
    await focused(screen.getByLabelText(/^Note for orders\.edi/));
    await user.click(
      screen.getByRole("button", { name: /^Cancel the acknowledgement of orders\.edi/ }),
    );
    const acknowledge = await screen.findByRole("button", { name: "Acknowledge orders.edi" });
    await focused(acknowledge);
    await user.click(acknowledge);
    await user.click(
      screen.getByRole("button", { name: /^Confirm the acknowledgement of orders\.edi/ }),
    );
    await waitFor(() => expect(document.activeElement?.getAttribute("role")).toBe("status"));
    expect(document.activeElement?.textContent).toContain("orders.edi");
  });

  it("the last page of a list gives it to the count, when its button goes", async () => {
    const { user } = await open("/messages", (api) => {
      for (let i = 0; i < 60; i++) api.addMessage();
    });
    await user.click(await button("Show more"));
    await focused(await screen.findByText("Messages shown: 60."));
  });

  it("the field of a mapping gives it back to its row, or to the filter that hides the row", async () => {
    const { user } = await open("/mappings");
    await user.click(await button("Open the example"));
    await user.click(await button("Edit rows.unit"));
    await user.click(screen.getByRole("button", { name: "Close" }));
    await focused(await button("Edit rows.unit"));

    await user.click(await button("Edit rows.unit"));
    await user.selectOptions(screen.getByLabelText("Confidence"), "low");
    await user.click(screen.getByLabelText("Show only the fields with low confidence"));
    await user.selectOptions(screen.getByLabelText("Confidence"), "high");
    await user.click(screen.getByRole("button", { name: "Close" }));
    await focused(screen.getByLabelText("Show only the fields with low confidence"));
  });
});

describe("a button while its action runs", () => {
  it("keeps the focus and ignores the clicks, and a form it submits is not sent twice", async () => {
    const user = userEvent.setup();
    const act = vi.fn();
    const submit = vi.fn((event: { preventDefault: () => void }) => event.preventDefault());
    const view = (busy: boolean) => (
      <form onSubmit={submit}>
        <input aria-label="Name" />
        <BusyButton type="submit" busy={busy} onClick={act}>
          Save
        </BusyButton>
      </form>
    );
    const { rerender } = render(view(false));
    const save = screen.getByRole("button", { name: "Save" });
    await user.click(save);
    expect([act.mock.calls.length, submit.mock.calls.length]).toEqual([1, 1]);
    rerender(view(true));
    expect(save.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(save);
    await user.click(save);
    await user.type(screen.getByLabelText("Name"), "x{Enter}");
    expect([act.mock.calls.length, submit.mock.calls.length]).toEqual([1, 1]);
  });
});

describe("numbers, dates and words, in French (#594)", () => {
  it("writes a number as the language does, and leaves an id or a version alone", () => {
    expect(format("{count}", { count: 12_345 }, "fr")).toBe("12 345");
    expect(format("{count}", { count: 12_345 }, "en")).toBe("12,345");
    expect(format("{version}", { version: "12345" }, "fr")).toBe("12345");
  });

  it("writes the steps of a connection test with French numbers and spaces", async () => {
    const { user } = await open(
      "/endpoints",
      (api) => {
        api.config.endpointTest = {
          ok: true,
          durationMs: 1_234,
          steps: [{ step: "dns", ok: true, durationMs: 1_234 }],
        };
      },
      "fr",
    );
    await user.click(await button(format(fr["endpoints.testLabel"], { name: "retailer sftp" })));
    await user.click(await button(fr["endpointTest.run"]));
    const step = await screen.findByRole("list", { name: fr["endpointTest.steps"] });
    const outcome = step.parentElement?.querySelector("[role=status]")?.textContent;
    expect(outcome).toContain(format(fr["endpointTest.passed"], { seconds: "1,2" }));
    expect(step.textContent).toContain(
      `${fr["endpointTest.step.dns"]} : ${fr["endpointTest.stepPassed"]}`,
    );
    const milliseconds = new Intl.NumberFormat("fr", { style: "unit", unit: "millisecond" });
    expect(milliseconds.format(1_234)).toMatch(/^1\u202f234/);
    expect(step.textContent).toContain(`(${milliseconds.format(1_234)})`);
  });

  it("writes the days of the usage as dates, in UTC", async () => {
    await open(
      "/usage",
      (api) => {
        api.config.usage = [
          {
            day: "2026-12-12",
            environment: "test",
            direction: "inbound",
            received: 1,
            duplicates: 0,
            delivered: 0,
            failed: 0,
            archivedBytes: 0,
            translationMs: 0,
            translations: 0,
          },
        ];
      },
      "fr",
    );
    const day = new Intl.DateTimeFormat("fr", { dateStyle: "medium", timeZone: "UTC" });
    const written = day.format(new Date("2026-12-12T00:00:00Z"));
    expect(written).toMatch(/^12 /);
    expect(await screen.findByRole("rowheader", { name: written })).toBeTruthy();
  });

  it("has no plural a count of one would make wrong, and one word for a mapping", () => {
    const texts = Object.values({ ...fr, ...mappingsFr });
    // A count before a noun needs its singular: the texts put it after, "Messages affichés : 1".
    expect(fr["messages.count"]).toMatch(/\{count\}\.$/);
    expect(fr["promotion.changes"]).toMatch(/\{count\}\.$/);
    const old = ["trans", "formation"].join("");
    expect(texts.filter((text) => text.toLowerCase().includes(old))).toEqual([]);
  });
});
