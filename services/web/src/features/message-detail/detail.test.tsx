import type { Components } from "@libredi/contracts/api";
import { ISSUE_CATALOGUE } from "@libredi/edifact";
import { createMemoryHistory } from "@tanstack/react-router";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import axe from "axe-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../App.tsx";
import { shownParty } from "../../routes/MessagePage.tsx";
import { fakeApi } from "../../test-api.ts";
import { VALID } from "../errors/fixtures.ts";

// The detail page of a message (#122): why it failed, what happened, its file, its documents in
// their two forms and its outputs, each in a tab.

const audit = async () =>
  (
    await axe.run(document.documentElement, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"] },
      rules: { "color-contrast": { enabled: false } },
    })
  ).violations.map((violation) => violation.id);

afterEach(() => vi.restoreAllMocks());

async function open(
  direction: "inbound" | "outbound" = "inbound",
  receipt: Components["schemas"]["MessageReceipt"] | null = null,
) {
  const api = fakeApi();
  const id = api.addMessage({ fileName: "orders.edi", state: "failed", direction }, VALID);
  const tree = api.addFile('{"message":{"type":"ORDERS"},"BGM":{"documentNameCode":"220"}}');
  const output = api.addFile("number;date\nPO1;2030-10-15\n");
  const replay = api.addMessage({
    state: "delivered",
    replayOf: id,
    fileName: "orders.edi",
    receivedAt: "2030-10-16T09:00:00.000Z",
  });
  api.histories.set(id, {
    error: {
      code: "UNKNOWN_CODE",
      message: "Code 999 is not in the code list of element 1001 (and 1 more)",
      issues: [
        {
          code: "UNKNOWN_CODE",
          severity: "error",
          message: "Code 999 is not in the code list of element 1001.",
          expected: "a code of list 1001",
          found: "999",
          tag: "BGM",
          element: 1,
          component: null,
          offset: VALID.indexOf("BGM"),
        },
      ],
      issueCount: 2,
    },
    transitions: [
      {
        from: "received",
        to: "parsed",
        at: "2030-10-15T08:00:01.000Z",
        component: "worker",
        flowId: "7",
        mappingVersions: [],
        mappings: [],
        error: null,
      },
      {
        from: "parsed",
        to: "failed",
        at: "2030-10-15T08:00:02.000Z",
        component: "worker",
        flowId: "7",
        mappingVersions: ["orders-in@2"],
        mappings: [],
        error: { code: "UNKNOWN_CODE", message: "Code 999 is not in the code list (and 1 more)" },
      },
    ],
    documents: [
      {
        position: 1,
        reference: "1",
        messageType: "ORDERS",
        messageVersion: "D.96A",
        edifact: tree,
        canonical: null,
      },
    ],
    outputs: [
      {
        version: 1,
        createdAt: "2030-10-15T08:00:03.000Z",
        mappings: [],
        files: [
          {
            fileName: "orders-1.csv",
            ...output,
            deliveredAt: "2030-10-15T08:00:04.000Z",
            receipt,
          },
        ],
      },
    ],
  });
  const history = createMemoryHistory({ initialEntries: [`/messages/${id}`] });
  render(<App baseUrl="/api" fetch={api.fetch} history={history} language="en" />);
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("API token"), api.add("reader", "viewer"));
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  await screen.findByRole("heading", { level: 1, name: "orders.edi" });
  return { api, id, user, replay, tree, output };
}

describe("the detail page of a message", () => {
  it("says why it failed, and tells what happened, oldest first, with its replays", async () => {
    const { replay } = await open();
    const failure = await screen.findByRole("region", { name: "Why it failed" });
    expect(
      within(failure).getByText("Code 999 is not in the code list of element 1001 (and 1 more)"),
    ).toBeTruthy();
    expect(within(failure).getByText("UNKNOWN_CODE")).toBeTruthy();

    const panel = screen.getByRole("tabpanel", { name: "What happened" });
    const events = within(panel)
      .getAllByRole("listitem")
      .map((item) => item.querySelector("p")?.textContent);
    expect(events).toEqual([
      "Received.",
      "Parsed from Received, by the worker",
      "Failed from Parsed, by the worker",
      "Output 1 written: orders-1.csv.",
      "File orders-1.csv delivered.",
      `Replayed as a new message: ${replay} (Delivered)`,
    ]);
    expect(within(panel).getByText("Mapping versions: orders-in@2.")).toBeTruthy();
    expect(
      within(panel).getByText("Code 999 is not in the code list (and 1 more)", { exact: false }),
    ).toBeTruthy();
    // The replay, from the details too.
    expect(screen.getAllByRole("link", { name: replay })).toHaveLength(2);
    expect(await audit()).toEqual([]);
  });

  it("moves between its tabs with the arrow keys, Home and End", async () => {
    const { user } = await open();
    const first = screen.getByRole("tab", { name: "What happened" });
    expect(first.getAttribute("aria-selected")).toBe("true");
    expect(first.tabIndex).toBe(0);
    first.focus();
    await user.keyboard("{ArrowRight}");
    const file = screen.getByRole("tab", { name: "File as received" });
    expect(document.activeElement).toBe(file);
    expect(file.getAttribute("aria-selected")).toBe("true");
    expect(first.tabIndex).toBe(-1);
    expect(screen.getByRole("tabpanel", { name: "File as received" })).toBeTruthy();
    await user.keyboard("{End}");
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Outputs" }));
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(first);
    await user.keyboard("{ArrowLeft}");
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Outputs" }));
    await user.keyboard("{Home}");
    expect(document.activeElement).toBe(first);
    // Only the panel of the selected tab is shown.
    expect(screen.getAllByRole("tabpanel")).toHaveLength(1);
  });

  it("points to the problems the worker found in the file, in plain words", async () => {
    const { user } = await open();
    await user.click(await screen.findByRole("button", { name: "See where in the file" }));
    const panel = screen.getByRole("tabpanel", { name: "File as received" });
    expect(document.activeElement).toBe(panel);
    const problems = await within(panel).findByRole("region", { name: "Problems" });
    expect(
      within(problems).getByText("Errors: 2. Warnings: 0. The first 1 are listed; the file has 2."),
    ).toBeTruthy();
    expect(
      within(problems).getByRole("heading", {
        name: `Error: ${ISSUE_CATALOGUE.UNKNOWN_CODE.title}`,
      }),
    ).toBeTruthy();
    expect(
      within(problems).getByText(
        "Found by the worker, with the rules of the flow, when it processed the message.",
      ),
    ).toBeTruthy();
    // UNA, UNB and UNH come first: BGM is the fourth row, and is marked.
    await user.click(within(problems).getByRole("link", { name: "Segment 4 (BGM)" }));
    const row = document.activeElement as HTMLElement;
    expect(row.textContent).toContain("BGM+220+PO1+9'");
    expect(row.className).toContain("has-problem");
    expect(await audit()).toEqual([]);
  });

  it("shows each document in its two forms side by side, loaded once opened", async () => {
    const { api, id, tree, user } = await open();
    const save = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    URL.createObjectURL = vi.fn(() => "blob:document");
    URL.revokeObjectURL = vi.fn();
    await user.click(screen.getByRole("tab", { name: "Documents" }));
    const panel = screen.getByRole("tabpanel", { name: "Documents" });
    // One document: open at once.
    expect(within(panel).getByText("Document 1 (order, ORDERS D.96A, reference 1)")).toBeTruthy();
    const edifact = await within(panel).findByRole("region", {
      name: "EDIFACT message, read from the file",
    });
    const shown = await within(edifact).findByRole("list", {
      name: "EDIFACT message, read from the file, as a tree",
    });
    expect(shown.textContent).toContain("documentNameCode");
    expect(shown.textContent).toContain('"220"');
    const canonical = within(panel).getByRole("region", {
      name: "Canonical document, given by the mappings",
    });
    expect(within(canonical).getByText(/^Not recorded/)).toBeTruthy();
    expect(api.calls.filter((call) => call.includes("/files/"))).toEqual([
      `GET /api/messages/${id}/files/${tree.sha256}`,
    ]);
    await user.click(
      within(edifact).getByRole("button", { name: `Download ${id}-1.edifact.json` }),
    );
    expect(save).toHaveBeenCalledOnce();
    expect(await audit()).toEqual([]);
  });

  it("puts the form the data comes from first: outbound, the canonical document", async () => {
    const { user } = await open("outbound");
    await user.click(screen.getByRole("tab", { name: "Documents" }));
    const panel = screen.getByRole("tabpanel", { name: "Documents" });
    expect(
      within(panel)
        .getAllByRole("heading", { level: 3 })
        .map((heading) => heading.textContent),
    ).toEqual([
      "Canonical document, read from the ERP file",
      "EDIFACT message, written by the mappings",
    ]);
  });

  it("lists the outputs with their files, shows one and downloads it", async () => {
    const { api, user, output } = await open();
    const save = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const blobs: Blob[] = [];
    URL.createObjectURL = vi.fn((blob: Blob) => {
      blobs.push(blob);
      return "blob:output";
    });
    URL.revokeObjectURL = vi.fn();
    await user.click(screen.getByRole("tab", { name: "Outputs" }));
    const table = screen.getByRole("table", { name: /^Output 1, written on/ });
    const rows = within(table).getAllByRole("row");
    expect(rows[1]?.textContent).toContain("orders-1.csv");
    expect(within(rows[1] as HTMLElement).getByText(/2030/)).toBeTruthy();

    const show = within(table).getByRole("button", { name: "Show orders-1.csv" });
    expect(show.getAttribute("aria-expanded")).toBe("false");
    await user.click(show);
    expect(
      within(table)
        .getByRole("button", { name: "Hide orders-1.csv" })
        .getAttribute("aria-expanded"),
    ).toBe("true");
    expect((await within(table).findByText(/PO1;2030-10-15/)).tagName).toBe("PRE");

    await user.click(within(table).getByRole("button", { name: "Download orders-1.csv" }));
    expect(save).toHaveBeenCalledOnce();
    expect(await blobs[0]?.text()).toBe("number;date\nPO1;2030-10-15\n");
    // The download took the bytes already shown: one request for the file.
    expect(api.calls.filter((call) => call.endsWith(output.sha256))).toHaveLength(1);
    expect(await audit()).toEqual([]);
  });

  it("shows the signed receipt of a partner under the delivery it proves", async () => {
    const receipt = {
      kind: "as2-mdn" as const,
      messageId: "<0123456789abcdef0123456789abcdef@libredi>",
      disposition: "automatic-action/MDN-sent-automatically; processed",
      mic: "47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=, sha-256",
      at: "2030-10-15T08:00:04.000Z",
    };
    const { user } = await open("outbound", receipt);
    await user.click(screen.getByRole("tab", { name: "Outputs" }));
    const row = await screen.findByRole("row", { name: /orders-1\.csv/ });
    const summary = within(row).getByText("The partner's signed receipt");
    expect(summary.closest("details")?.open).toBe(false);
    await user.click(summary);
    for (const proof of [receipt.messageId, receipt.disposition, receipt.mic]) {
      expect(within(row).getByText(proof)).toBeTruthy();
    }
    expect(await audit()).toEqual([]);
  });

  it("explains a message whose processing stopped, and how to send it back", async () => {
    const api = fakeApi();
    const id = api.addMessage({ fileName: "stopped.edi", state: "failed" }, VALID);
    api.histories.set(id, {
      error: {
        code: "PROCESSING_STOPPED",
        message:
          "Processing stopped while running the mappings after 16 attempt(s): TypeError: fetch failed. Once the cause is fixed, replay the message.",
        issues: [],
        issueCount: null,
      },
    });
    const history = createMemoryHistory({ initialEntries: [`/messages/${id}`] });
    render(<App baseUrl="/api" fetch={api.fetch} history={history} language="en" />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("API token"), api.add("ops", "operator"));
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    const failure = await screen.findByRole("region", { name: "Why it failed" });
    expect(within(failure).getByText(/^The worker gave up on this message/)).toBeTruthy();
    // No position to show: nothing to see in the file.
    expect(within(failure).queryByRole("button", { name: "See where in the file" })).toBeNull();
    expect(screen.getByRole("region", { name: "Replay" })).toBeTruthy();
    expect(await audit()).toEqual([]);
  });

  it("advises against the replay of a file whose interchanges were partly received, and asks to confirm it (#665)", async () => {
    const api = fakeApi();
    const error = {
      code: "INTERCHANGE_RECEIVED_ALREADY",
      message: "2 of the 3 interchanges of the file were received already.",
    };
    const id = api.addMessage({ fileName: "mixed.edi", state: "failed", error }, VALID);
    api.histories.set(id, { error: { ...error, issues: [], issueCount: null } });
    const history = createMemoryHistory({ initialEntries: [`/messages/${id}`] });
    render(<App baseUrl="/api" fetch={api.fetch} history={history} language="en" />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("API token"), api.add("ops", "operator"));
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    const failure = await screen.findByRole("region", { name: "Why it failed" });
    expect(
      within(failure).getByText(/Do not replay it: .* Ask the partner for the new/),
    ).toBeTruthy();
    expect(within(failure).queryByText(/replay this message/)).toBeNull();

    const replay = screen.getByRole("region", { name: "Replay" });
    const button = within(replay).getByRole("button", { name: "Replay in test" });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    await user.click(
      within(replay).getByLabelText(
        "Some interchanges of this file were processed before: a replay delivers them again. I confirm the replay.",
      ),
    );
    await user.click(button);
    await within(replay).findByText(/Replayed as a new message:/);
    expect(api.replays).toHaveLength(1);
  });

  it.each([
    [
      "en",
      "Why it failed",
      "The sender of the file is not the partner it came from",
      "The file names as its sender (UNB): SENDER (qualifier 14).",
      /^Once the cause is fixed, replay this message .* recorded as a duplicate of this one/,
    ],
    [
      "fr",
      "Pourquoi il a échoué",
      "L’expéditeur du fichier n’est pas le partenaire d’où il vient",
      "Le fichier donne comme expéditeur (UNB) : SENDER (qualifiant 14).",
      /^Une fois la cause corrigée, rejouez ce message .* enregistré comme un doublon de celui-ci/,
    ],
  ] as const)(
    "shows the sender a refused file names, and to fix then replay (%s)",
    async (language, title, plain, sender, fix) => {
      const api = fakeApi();
      const id = api.addMessage(
        { fileName: "po-0100.edi", state: "failed", partnerId: "1" },
        VALID,
      );
      api.histories.set(id, {
        error: {
          code: "SENDER_NOT_PARTNER",
          message:
            "The sender of interchange 1 of the file (UNB) is not one of the identifiers of the partner it came from: the file is not processed, and gets no acknowledgement.",
          issues: [],
          issueCount: null,
        },
      });
      const history = createMemoryHistory({ initialEntries: [`/messages/${id}`] });
      render(<App baseUrl="/api" fetch={api.fetch} history={history} language={language} />);
      const user = userEvent.setup();
      await user.type(
        screen.getByLabelText(language === "en" ? "API token" : "Jeton d’API"),
        api.add("ops", "operator"),
      );
      await user.click(
        screen.getByRole("button", { name: language === "en" ? "Sign in" : "Se connecter" }),
      );
      const failure = await screen.findByRole("region", { name: title });
      expect(within(failure).getByText(plain)).toBeTruthy();
      // Read from the bytes of the file in this browser: the worker's sentence does not name it.
      // (The matcher compares with the text whose spaces, non-breaking ones too, are made plain.)
      expect(await within(failure).findByText(sender)).toBeTruthy();
      expect(within(failure).getByText(fix)).toBeTruthy();
      expect(await audit()).toEqual([]);
    },
  );

  it("says when the sender of a refused file cannot be read here", async () => {
    const api = fakeApi();
    const id = api.addMessage(
      { fileName: "no-unb.edi", state: "failed", partnerId: "1" },
      "not an interchange",
    );
    api.histories.set(id, {
      error: {
        code: "SENDER_NOT_PARTNER",
        message:
          "The partner the file came from has no identifiers, so the sender of its interchanges cannot be checked: it is not processed.",
        issues: [],
        issueCount: null,
      },
    });
    const history = createMemoryHistory({ initialEntries: [`/messages/${id}`] });
    render(<App baseUrl="/api" fetch={api.fetch} history={history} language="en" />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("API token"), api.add("reader", "viewer"));
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    const failure = await screen.findByRole("region", { name: "Why it failed" });
    expect(
      await within(failure).findByText(/^The sender could not be read from the file here/),
    ).toBeTruthy();
    expect(within(failure).queryByText(/^The file names as its sender/)).toBeNull();
  });

  it("offers no sender to add for a file that came from no partner", async () => {
    const api = fakeApi();
    const id = api.addMessage({ fileName: "nobody.edi", state: "failed" }, VALID);
    api.histories.set(id, {
      error: {
        code: "SENDER_NOT_PARTNER",
        message:
          "The file came from no partner, so the sender of its interchanges cannot be checked: it is not processed.",
        issues: [],
        issueCount: null,
      },
    });
    const history = createMemoryHistory({ initialEntries: [`/messages/${id}`] });
    render(<App baseUrl="/api" fetch={api.fetch} history={history} language="en" />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("API token"), api.add("ops", "operator"));
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    const failure = await screen.findByRole("region", { name: "Why it failed" });
    // The worker's sentence says what to do; there is no partner to add an identifier to.
    expect(within(failure).getByText(/^The file came from no partner/)).toBeTruthy();
    expect(within(failure).queryByText(/^The file names as its sender/)).toBeNull();
    expect(within(failure).queryByText(/^If this identifier is the partner's/)).toBeNull();
  });

  it("asks for a corrected file, not a replay, when the problem is in the file", async () => {
    const api = fakeApi();
    const id = api.addMessage({ fileName: "broken.edi", state: "failed", partnerId: "1" }, VALID);
    api.histories.set(id, {
      error: {
        code: "UNT_COUNT_MISMATCH",
        message: "UNT says 4 segments; the message has 3.",
        issues: [],
        issueCount: null,
      },
    });
    const history = createMemoryHistory({ initialEntries: [`/messages/${id}`] });
    render(<App baseUrl="/api" fetch={api.fetch} history={history} language="en" />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("API token"), api.add("ops", "operator"));
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    const failure = await screen.findByRole("region", { name: "Why it failed" });
    expect(within(failure).getByText(/^The problem is in the file itself/)).toBeTruthy();
    expect(within(failure).queryByText(/^Once the cause is fixed, replay/)).toBeNull();
  });

  it("shows a sender without its hidden characters, and not beyond 35 of them", () => {
    expect(shownParty("SENDER\u202Eevil\u0007")).toBe("SENDERevil");
    expect(shownParty("A".repeat(50))).toBe(`${"A".repeat(35)}…`);
    expect(shownParty("9520000000011")).toBe("9520000000011");
  });

  it("names the flow and the mapping versions that processed it, and those of a replay", async () => {
    const api = fakeApi();
    const original = api.addMessage({ fileName: "orders.edi", state: "delivered" }, VALID);
    const id = api.addMessage(
      { fileName: "orders.edi", state: "delivered", replayOf: original },
      VALID,
    );
    const ref = { versionId: "41", mappingId: "7", name: "orders in", version: 3 };
    const output = api.addFile("number\nPO1\n");
    api.histories.set(id, {
      processedWith: {
        flow: { id: "5", name: "Orders from the retailer" },
        mappings: [ref],
        at: "2030-10-15T08:00:02.000Z",
      },
      replayedWith: [ref],
      transitions: [
        {
          from: "validated",
          to: "mapped",
          at: "2030-10-15T08:00:02.000Z",
          component: "worker",
          flowId: "5",
          mappingVersions: ["41"],
          mappings: [ref],
          error: null,
        },
      ],
      outputs: [
        {
          version: 1,
          createdAt: "2030-10-15T08:00:03.000Z",
          mappings: [ref],
          files: [{ fileName: "orders.csv", ...output, deliveredAt: null, receipt: null }],
        },
      ],
    });
    const history = createMemoryHistory({ initialEntries: [`/messages/${id}`] });
    render(<App baseUrl="/api" fetch={api.fetch} history={history} language="en" />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("API token"), api.add("reader", "viewer"));
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    const processed = await screen.findByText("Processed with");
    expect(processed.nextElementSibling?.textContent).toBe(
      "the flow “Orders from the retailer”, mapping versions orders in v3",
    );
    expect(screen.getByText("Replayed with").nextElementSibling?.textContent).toBe("orders in v3");
    // Each move names the versions it ran with, by name rather than by id.
    expect(screen.getByText("Mapping versions: orders in v3.")).toBeTruthy();
    await user.click(screen.getByRole("tab", { name: "Outputs" }));
    expect(
      screen.getByRole("table", { name: /^Output 1/ }).querySelector("caption")?.textContent,
    ).toContain("(mapping versions: orders in v3)");
    expect(await audit()).toEqual([]);
  });

  it("says of a delivery in shadow mode that nobody received the files (#806)", async () => {
    const api = fakeApi();
    const id = api.addMessage({ fileName: "orders.edi", state: "delivered" }, VALID);
    const move = { from: "mapped", to: "delivered", component: "worker", flowId: "5" } as const;
    const rest = { at: "2030-10-15T08:00:02.000Z", mappingVersions: [], mappings: [], error: null };
    api.histories.set(id, { transitions: [{ ...move, ...rest, shadow: true }] });
    const history = createMemoryHistory({ initialEntries: [`/messages/${id}`] });
    render(<App baseUrl="/api" fetch={api.fetch} history={history} language="en" />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("API token"), api.add("reader", "viewer"));
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    // Also once the installation has left shadow mode: the page no longer says so at its top.
    expect(
      await screen.findByText(/written to the shadow folder, and nobody received them/),
    ).toBeTruthy();
    expect(screen.queryByRole("complementary", { name: /^Shadow mode/ })).toBeNull();
  });

  it("waits for the worker on a message it has not processed", async () => {
    const api = fakeApi();
    const id = api.addMessage({ fileName: "new.edi" }, VALID);
    const history = createMemoryHistory({ initialEntries: [`/messages/${id}`] });
    render(<App baseUrl="/api" fetch={api.fetch} history={history} language="fr" />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Jeton d’API"), api.add("reader", "viewer"));
    await user.click(screen.getByRole("button", { name: "Se connecter" }));
    expect(await screen.findByText("Le worker n’a pas encore traité le message.")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Pourquoi il a échoué" })).toBeNull();
    await user.click(screen.getByRole("tab", { name: "Documents" }));
    expect(screen.getByText(/^Aucun document enregistré/)).toBeTruthy();
    await user.click(screen.getByRole("tab", { name: "Sorties" }));
    expect(screen.getByText(/^Pas encore de sortie/)).toBeTruthy();
  });
});

describe("what a partner sent, on the detail page", () => {
  it("is shown as text, never as markup: a name or a file cannot add an element to the page", async () => {
    const api = fakeApi();
    const hostile = '<img src=x onerror="alert(1)"><script>alert(2)</script>.edi';
    const id = api.addMessage({ fileName: hostile, state: "delivered" }, VALID);
    const output = api.addFile('<svg onload="alert(3)"></svg><iframe src="javascript:alert(4)">');
    api.histories.set(id, {
      error: null,
      transitions: [],
      transitionsTruncated: false,
      documents: [],
      outputs: [
        {
          version: 1,
          createdAt: "2030-10-15T08:00:03.000Z",
          // The versions of the output, as the api gives them since #492.
          mappings: [],
          files: [
            {
              fileName: '<b onmouseover="alert(5)">out</b>.csv',
              ...output,
              deliveredAt: null,
              receipt: null,
            },
          ],
        },
      ],
      replays: [],
    } as never);
    const history = createMemoryHistory({ initialEntries: [`/messages/${id}`] });
    render(<App baseUrl="/api" fetch={api.fetch} history={history} language="en" />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("API token"), api.add("reader", "viewer"));
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByRole("heading", { level: 1, name: hostile });
    await user.click(screen.getByRole("tab", { name: "Outputs" }));
    await user.click(screen.getByRole("button", { name: /^Show <b onmouseover/ }));
    expect((await screen.findByText(/<svg onload/)).tagName).toBe("PRE");
    // Every hostile name and byte is text: none of it became an element or an attribute.
    expect(document.querySelectorAll("img, script, svg, iframe, b")).toHaveLength(0);
    expect(document.querySelectorAll("[onerror], [onload], [onmouseover]")).toHaveLength(0);
  });
});
