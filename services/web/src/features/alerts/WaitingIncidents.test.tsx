import type { Components } from "@libredi/contracts/api";
import { createMemoryHistory } from "@tanstack/react-router";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import axe from "axe-core";
import { describe, expect, it } from "vitest";
import { App } from "../../App.tsx";
import { fr } from "../../i18n/fr.ts";
import { format } from "../../i18n/i18n.tsx";
import { fakeApi } from "../../test-api.ts";
import { mayAcknowledge } from "./WaitingIncidents.tsx";

type Incident = Components["schemas"]["AlertIncident"];

const failed: Incident = {
  incident: "a".repeat(64),
  kind: "failed",
  messageId: "0195f000-0000-7000-8000-000000000001",
  fileName: "orders-1.edi",
  partner: "Sample Retail",
  state: "failed",
  since: "2026-12-12T08:00:00.000Z",
  error: { code: "EDI-STRUCTURE-001", message: "The interchange is not closed." },
  acknowledged: null,
};
const stuck: Incident = {
  incident: "b".repeat(64),
  kind: "stuck",
  messageId: "0195f000-0000-7000-8000-000000000002",
  fileName: "orders-2.edi",
  partner: null,
  state: "mapped",
  since: "2026-12-12T08:30:00.000Z",
  error: null,
  acknowledged: null,
};
const taken: Incident = {
  incident: "c".repeat(64),
  kind: "missing-acknowledgement",
  messageId: "0195f000-0000-7000-8000-000000000003",
  fileName: null,
  partner: "Sample Retail",
  state: "delivered",
  since: "2026-12-12T07:00:00.000Z",
  error: null,
  acknowledged: { at: "2026-12-12T09:00:00.000Z", tokenId: "ops-token", note: "Called them" },
};

function setup(
  role: "viewer" | "operator" | "admin" = "operator",
  incidents: Incident[] = [failed, stuck, taken],
  language: "en" | "fr" = "en",
) {
  const api = fakeApi();
  for (const item of incidents) api.config.incidents.push({ environment: "test", item });
  const history = createMemoryHistory({ initialEntries: ["/alerts"] });
  render(<App baseUrl="/api" fetch={api.fetch} history={history} language={language} />);
  return { api, user: userEvent.setup(), token: api.add("someone", role) };
}

async function signIn(user: ReturnType<typeof userEvent.setup>, token: string, language = "en") {
  await user.type(screen.getByLabelText(language === "en" ? "API token" : "Jeton d’API"), token);
  await user.click(
    screen.getByRole("button", { name: language === "en" ? "Sign in" : "Se connecter" }),
  );
}

/** The console starts on production for those who may; these tests look at test. */
async function onTest(user: ReturnType<typeof userEvent.setup>) {
  const select = await screen.findByLabelText("Environment");
  await user.selectOptions(select, "test");
}

describe("what waits for a person", () => {
  it("lists the incidents in plain words, with the file linked to its message", async () => {
    const { user, token } = setup();
    await signIn(user, token);
    await onTest(user);

    const table = await screen.findByRole("table", { name: "Incidents of the test environment" });
    const rows = within(table).getAllByRole("row");
    expect(rows).toHaveLength(4);
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((cell) => cell.textContent),
    ).toEqual(["Kind", "Message", "Partner", "Since", "Why", "State"]);
    const first = within(rows[1] as HTMLElement);
    expect(first.getByText("Failed")).toBeTruthy();
    expect(first.getByRole("link", { name: "orders-1.edi" }).getAttribute("href")).toBe(
      `/messages/${failed.messageId}`,
    );
    expect(first.getByText("Sample Retail")).toBeTruthy();
    expect(first.getByText("EDI-STRUCTURE-001")).toBeTruthy();
    expect(first.getByText("The interchange is not closed.").getAttribute("lang")).toBe("en");
    expect(first.getByText("Open")).toBeTruthy();

    const second = within(rows[2] as HTMLElement);
    expect(second.getByText("Stuck in a step")).toBeTruthy();
    expect(second.getByText("No partner")).toBeTruthy();
    expect(second.getByText("It stays in the step “Mapped”.")).toBeTruthy();

    const third = within(rows[3] as HTMLElement);
    expect(third.getByText("Not acknowledged")).toBeTruthy();
    expect(third.getByText("(no file name)")).toBeTruthy();
    expect(third.getByText(/Acknowledged by ops-token on /)).toBeTruthy();
    expect(third.getByText("Note: Called them")).toBeTruthy();
    expect(third.queryByRole("button")).toBeNull();
  });

  it("says when nothing waits for a person", async () => {
    const { user, token } = setup("operator", []);
    await signIn(user, token);
    await onTest(user);
    expect(await screen.findByText("Nothing waits for a person.")).toBeTruthy();
  });

  it("acknowledges an incident with a note, then shows it acknowledged", async () => {
    const { api, user, token } = setup();
    await signIn(user, token);
    await onTest(user);

    await user.click(await screen.findByRole("button", { name: "Acknowledge orders-1.edi" }));
    await user.type(screen.getByLabelText("Note for orders-1.edi (optional)"), "On it");
    await user.click(
      screen.getByRole("button", { name: "Confirm the acknowledgement of orders-1.edi" }),
    );

    expect(await screen.findByText("Acknowledged: orders-1.edi.")).toBeTruthy();
    expect(api.config.acknowledgements).toEqual([
      { environment: "test", incident: failed.incident, body: { note: "On it" } },
    ]);
    const row = screen.getByRole("link", { name: "orders-1.edi" }).closest("tr") as HTMLElement;
    expect(await within(row).findByText(/Acknowledged by someone on /)).toBeTruthy();
    expect(within(row).queryByRole("button")).toBeNull();
    // The other incident is still open, and can be acknowledged without a note.
    await user.click(screen.getByRole("button", { name: "Acknowledge orders-2.edi" }));
    await user.click(
      screen.getByRole("button", { name: "Confirm the acknowledgement of orders-2.edi" }),
    );
    await screen.findByText("Acknowledged: orders-2.edi.");
    expect(api.config.acknowledgements.at(-1)).toEqual({
      environment: "test",
      incident: stuck.incident,
      body: {},
    });
  });

  it("does not offer to acknowledge to a viewer", async () => {
    const { user, token } = setup("viewer");
    await signIn(user, token);
    await onTest(user);
    await screen.findByRole("table", { name: "Incidents of the test environment" });
    expect(screen.queryByRole("button", { name: /^Acknowledge / })).toBeNull();
    expect(screen.getAllByText("Open")).toHaveLength(2);
  });

  it("passes the accessibility audit, in French", async () => {
    const { user, token } = setup("operator", undefined, "fr");
    await signIn(user, token, "fr");
    // The French names from the catalogue: the spell check of CI reads test files as English.
    const select = await screen.findByLabelText(fr["messages.environment"]);
    await user.selectOptions(select, "test");
    await screen.findByRole("table", {
      name: format(fr["alerts.waiting.caption"], { environment: "test" }),
    });
    expect(
      screen.getByRole("button", {
        name: format(fr["alerts.waiting.acknowledgeLabel"], { file: "orders-1.edi" }),
      }),
    ).toBeTruthy();
    const results = await axe.run(document.documentElement, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"] },
      rules: { "color-contrast": { enabled: false } },
    });
    expect(results.violations.map((violation) => violation.id)).toEqual([]);
  });
});

describe("who may acknowledge", () => {
  const me = (role: "viewer" | "operator" | "admin", environments: string[]) => ({
    role,
    environments,
  });
  it("is operators in test and admins in production, with the environment on their token", () => {
    expect(mayAcknowledge(me("viewer", ["test"]), "test")).toBe(false);
    expect(mayAcknowledge(me("operator", ["test"]), "test")).toBe(true);
    expect(mayAcknowledge(me("operator", ["test", "production"]), "production")).toBe(false);
    expect(mayAcknowledge(me("admin", ["production"]), "production")).toBe(true);
    expect(mayAcknowledge(me("admin", ["test"]), "production")).toBe(false);
  });
});
