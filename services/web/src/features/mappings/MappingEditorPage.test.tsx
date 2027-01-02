import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createBrowserHistory,
  createMemoryHistory,
  RouterContextProvider,
} from "@tanstack/react-router";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import axe from "axe-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../App.tsx";
import { I18nProvider } from "../../i18n/i18n.tsx";
import { createAppRouter } from "../../router.tsx";
import { fakeApi } from "../../test-api.ts";
import { findingsOf } from "./lint.ts";
import { MappingEditorPage } from "./MappingEditorPage.tsx";
import { mappingsFr } from "./messages.fr.ts";
import { type PreviewRunner, runInPlace } from "./preview.ts";
import type { MappingFile, MappingStore } from "./store.ts";

const example = readFileSync(
  join(process.cwd(), "../../contracts/mapping/examples/order-to-csv.mapping.yaml"),
  "utf8",
);

function fakeStore(file?: MappingFile) {
  const saved: MappingFile[] = [];
  const store: MappingStore = {
    open: vi.fn(async () => file),
    save: vi.fn(async (next: MappingFile) => {
      saved.push(next);
    }),
  };
  return { store, saved };
}

function renderPage(
  store: MappingStore = fakeStore().store,
  language: "en" | "fr" = "en",
  lint: PreviewRunner["lint"] = findingsOf,
) {
  const user = userEvent.setup();
  render(
    <I18nProvider language={language}>
      <RouterContextProvider router={createAppRouter(createMemoryHistory())}>
        <MappingEditorPage store={store} runner={{ run: runInPlace, lint, close: () => {} }} />
      </RouterContextProvider>
    </I18nProvider>,
  );
  return user;
}

const status = (text: string | RegExp) => screen.findByText(text, {}, { timeout: 2000 });

async function openExample(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "Open the example" }));
  await status("The output is what the fixture expects.");
}

describe("the mapping editor", () => {
  it("opens a mapping, checks it against the contract and runs its fixture", async () => {
    const user = renderPage();
    expect(screen.getByRole("heading", { level: 1, name: "Mappings" })).toBeTruthy();
    expect(screen.getByText("No mapping is open.")).toBeTruthy();
    await openExample(user);
    expect(screen.getByText("The mapping follows the contract.")).toBeTruthy();
    expect(
      screen.getByText(
        "Order to ERP order lines (CSV), version 3. Fields: 11. With low confidence: 0.",
      ),
    ).toBeTruthy();
    const table = screen.getByRole("table", { name: "Fields" });
    const unit = within(table).getByRole("button", { name: "Edit rows.unit" }).closest("tr");
    expect(unit?.textContent).toContain("$lookup($lookups.erpUnits, quantity.unit)");
    expect(unit?.textContent).toContain("High");
    expect(unit?.textContent).toContain("Sample ERP import guide, version 4, Column UNIT");
  });

  it("edits a field with the keyboard, and the preview follows", async () => {
    const user = renderPage();
    await openExample(user);
    screen.getByRole("button", { name: "Edit rows.unit" }).focus();
    await user.keyboard("{Enter}");
    const heading = screen.getByRole("heading", { name: "Field rows.unit" });
    expect(document.activeElement).toBe(heading);

    const expression = screen.getByLabelText("JSONata expression");
    await user.clear(expression);
    await user.type(expression, "quantity.unit");
    expect(screen.getByText("The expression is valid.")).toBeTruthy();
    await status("2 differences with what the fixture expects.");
    const diff = screen.getByRole("table", { name: "Preview" });
    expect(within(diff).getByText("rows[0].unit")).toBeTruthy();
    expect(within(diff).queryByText("low confidence")).toBeNull();

    // Lowered by the reviewer: the differences on that field are marked.
    await user.selectOptions(screen.getByLabelText("Confidence"), "low");
    const row = within(diff).getByText("rows[0].unit").closest("tr");
    expect(row?.className).toContain("confidence-low");
    expect(within(row as HTMLElement).getByText("low confidence")).toBeTruthy();
    expect(screen.getByText(/Fields: 11\. With low confidence: 1\./)).toBeTruthy();
    expect(screen.getByText("Changed since it was opened")).toBeTruthy();
  });

  it("says where an expression does not parse, and marks the character", async () => {
    const user = renderPage();
    await openExample(user);
    await user.click(screen.getByRole("button", { name: "Edit rows.gtin" }));
    const expression = screen.getByLabelText("JSONata expression");
    await user.type(expression, " +");
    expect(expression.getAttribute("aria-invalid")).toBe("true");
    const message = screen.getByText(
      'Line 1, column 14: The expression ends where a value is expected, after "product.gtin +".',
    );
    expect(expression.getAttribute("aria-describedby")?.split(" ")).toContain(message.id);
    expect(document.querySelector("mark.expression-error")).toBeTruthy();
    // The translator refuses the same expression: so does the preview.
    await status(/The mapping fails on this input, at rows\.gtin/);
  });

  it("refuses the functions a mapping may not call, as the translator does", async () => {
    const user = renderPage();
    await openExample(user);
    await user.click(screen.getByRole("button", { name: "Edit rows.order_date" }));
    const expression = screen.getByLabelText("JSONata expression");
    await user.clear(expression);
    await user.type(expression, "$now()");
    expect(screen.getByText(/now/, { selector: ".field-error" })).toBeTruthy();
    expect(expression.getAttribute("aria-invalid")).toBe("true");
  });

  it("changes the confidence, the specification and the note, and downloads the file", async () => {
    const { store, saved } = fakeStore({ name: "orders.mapping.yaml", text: `# Kept\n${example}` });
    const user = renderPage(store);
    await user.click(screen.getByRole("button", { name: "Open a mapping file" }));
    await status("File: orders.mapping.yaml");
    await user.click(screen.getByRole("button", { name: "Edit rows.gtin" }));
    await user.selectOptions(screen.getByLabelText("Confidence"), "medium");
    await user.type(screen.getByLabelText("Specification: document"), "Guide v2");
    await user.type(screen.getByLabelText("Note for the next reader"), "Checked.");
    await user.click(screen.getByRole("button", { name: "Close" }));
    await user.click(screen.getByRole("button", { name: "Download" }));
    expect(saved).toHaveLength(1);
    expect(saved[0]?.name).toBe("orders.mapping.yaml");
    expect(saved[0]?.text.startsWith("# Kept\n")).toBe(true);
    expect(saved[0]?.text).toContain(
      "      gtin:\n        expression: product.gtin\n        confidence: medium\n        specRef:\n          source: Guide v2\n        note: Checked.\n",
    );
    await waitFor(() => expect(screen.queryByText("Changed since it was opened")).toBeNull());
  });

  it("shows only the fields with low confidence when asked", async () => {
    const lowered = example.replace(
      "confidence: high\n      order_date",
      "confidence: low\n      order_date",
    );
    const user = renderPage(fakeStore({ name: "m.yaml", text: lowered }).store);
    await user.click(screen.getByRole("button", { name: "Open a mapping file" }));
    await status("The output is what the fixture expects.");
    await user.click(screen.getByLabelText("Show only the fields with low confidence"));
    const table = screen.getByRole("table", { name: "Fields" });
    expect(
      within(table)
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual(["Edit rows.order_number"]);
  });

  it("edits the fixture, and takes the output as what is expected", async () => {
    const user = renderPage();
    await openExample(user);
    const expected = screen.getByLabelText("Expected output (JSON)");
    fireEvent.change(expected, { target: { value: "{" } });
    expect(screen.getByText(/^Not valid JSON:/)).toBeTruthy();
    fireEvent.change(expected, { target: { value: '{"rows": []}' } });
    await status("2 differences with what the fixture expects.");
    await user.click(screen.getByRole("button", { name: "Use the output as the expected output" }));
    await status("The output is what the fixture expects.");
  });

  it("tells a file that is not YAML, and one that breaks the contract", async () => {
    const broken = fakeStore({ name: "bad.yaml", text: "fields: [1, 2" });
    const user = renderPage(broken.store);
    await user.click(screen.getByRole("button", { name: "Open a mapping file" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /^This file is not valid YAML: /,
    );

    broken.store.open = vi.fn(async () => ({
      name: "wrong.yaml",
      text: example.replace("formatVersion: 1", "formatVersion: 2"),
    }));
    await user.click(screen.getByRole("button", { name: "Open a mapping file" }));
    expect(await screen.findByText("The mapping does not follow the contract:")).toBeTruthy();
    expect(screen.getByText("formatVersion: must be equal to constant")).toBeTruthy();
  });

  it("speaks French", async () => {
    const user = renderPage(undefined, "fr");
    expect(screen.getByText(mappingsFr["mappings.empty"])).toBeTruthy();
    await user.click(screen.getByRole("button", { name: mappingsFr["mappings.file.example"] }));
    expect(await status(mappingsFr["mappings.preview.pass"])).toBeTruthy();
    expect(
      screen.getByRole("button", {
        name: mappingsFr["mappings.edit"].replace("{field}", "rows.unit"),
      }),
    ).toBeTruthy();
  });
});

describe("the probable mistakes of a mapping (#856)", () => {
  const list = (field: string) =>
    within(screen.getByRole("button", { name: `Edit ${field}` }).closest("tr") as HTMLElement);

  it("finds none in the example", async () => {
    const lint = vi.fn(findingsOf);
    const user = renderPage(fakeStore().store, "en", lint);
    await user.click(screen.getByRole("button", { name: "Open the example" }));
    await waitFor(() => expect(lint).toHaveBeenCalledOnce());
    await expect(lint.mock.results[0]?.value).resolves.toEqual([]);
    expect(screen.queryByText(/^Probable mistakes: /)).toBeNull();
  });

  it("shows each under its field and at its place, and drops it once it is changed", async () => {
    const text = example
      .replace("quantity.value", "quantity.valeu")
      .replace("product.gtin", "product.gtni");
    const user = renderPage(fakeStore({ name: "m.mapping.yaml", text }).store);
    await user.click(await screen.findByRole("button", { name: "Open a mapping file" }));
    expect(await screen.findByText("Probable mistakes: 2.")).toBeTruthy();
    const QUANTITY = /There is no valeu .*Did you mean value\?/;
    expect(list("rows.quantity").getByText(QUANTITY)).toBeTruthy();
    expect(list("rows.gtin").getByText(/Did you mean gtin\?/)).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Edit rows.quantity" }));
    const panel = screen.getByRole("heading", { name: "Field rows.quantity" }).parentElement;
    const editor = within(panel as HTMLElement);
    // It stops nothing: the expression is valid, and its place is marked.
    expect(editor.getByText("The expression is valid.")).toBeTruthy();
    expect(editor.getByText(QUANTITY).parentElement?.textContent).toMatch(/^Line 1, column \d+: /);
    expect(panel?.querySelector(".expression-finding")).not.toBeNull();

    await user.clear(editor.getByRole("textbox", { name: "JSONata expression" }));
    await user.type(editor.getByRole("textbox", { name: "JSONata expression" }), "quantity.value");
    expect(screen.queryByText(QUANTITY)).toBeNull();
    expect(await screen.findByText("Probable mistakes: 1.")).toBeTruthy();
  }, 20_000);

  it("says of a mapping as a whole what is about no field", async () => {
    const text = example.replace("lookups:\n", "lookups:\n  unread:\n    A: B\n");
    const user = renderPage(fakeStore({ name: "m.mapping.yaml", text }).store);
    await user.click(await screen.findByRole("button", { name: "Open a mapping file" }));
    await screen.findByText("Probable mistakes: 1.");
    expect(screen.getByRole("list", { name: "Probable mistakes" }).textContent).toContain("unread");
    // Nothing of it stays with another mapping, nor is a wrong document read.
    await user.click(screen.getByRole("button", { name: "Open the example" }));
    expect(screen.queryByText("Probable mistakes: 1.")).toBeNull();
  });

  it("keeps the editor as it was when it fails, and does not read a wrong document", async () => {
    const lint = vi.fn(async () => {
      throw new TypeError("a bug of the lint");
    });
    const wrong = example.replace("lookups:\n", "lookups: text\nwas:\n");
    const user = renderPage(fakeStore({ name: "m.mapping.yaml", text: wrong }).store, "en", lint);
    await openExample(user);
    await waitFor(() => expect(lint).toHaveBeenCalledOnce());
    await user.click(screen.getByRole("button", { name: "Open a mapping file" }));
    await screen.findByText("File: m.mapping.yaml");
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(lint).toHaveBeenCalledOnce();
    expect(screen.queryByText(/^Probable mistakes: /)).toBeNull();
  });
});

describe("the route", () => {
  it("is in the menu of every role, and loads the editor when opened", async () => {
    const api = fakeApi();
    const history = createMemoryHistory({ initialEntries: ["/"] });
    render(<App baseUrl="/api" fetch={api.fetch} history={history} language="en" />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("API token"), api.add("reader", "viewer"));
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    const nav = await screen.findByRole("navigation", { name: "Main" });
    await user.click(within(nav).getByRole("link", { name: "Mappings" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Mappings" })).toBeTruthy();
    expect(screen.getByText("No mapping is open.")).toBeTruthy();
  });
});

describe("unsaved changes (#591)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  const QUESTION =
    "The mapping has changes that were not downloaded. Leave them? They will be lost.";
  const expressionOf = () =>
    screen.getByRole("textbox", { name: "JSONata expression" }) as HTMLTextAreaElement;

  async function change(user: ReturnType<typeof userEvent.setup>) {
    await openExample(user);
    await user.click(screen.getByRole("button", { name: "Edit rows.unit" }));
    await user.clear(expressionOf());
    await user.type(expressionOf(), "quantity.value");
  }

  it("are kept unless the person agrees, when another mapping is opened", async () => {
    const confirm = vi.spyOn(globalThis, "confirm").mockReturnValue(false);
    const { store } = fakeStore({ name: "other.mapping.yaml", text: example });
    const user = renderPage(store);
    await change(user);
    // Nothing is asked for a file that is not opened: nothing is lost.
    expect(confirm).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Open the example" }));
    expect(confirm.mock.calls).toEqual([[QUESTION]]);
    expect(expressionOf().value).toBe("quantity.value");
    await user.click(screen.getByRole("button", { name: "Open a mapping file" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(2));
    expect(expressionOf().value).toBe("quantity.value");

    confirm.mockReturnValue(true);
    await user.click(screen.getByRole("button", { name: "Open a mapping file" }));
    expect(await screen.findByText("File: other.mapping.yaml")).toBeTruthy();
    expect(screen.queryByText("Changed since it was opened")).toBeNull();
  });

  it("include the text of a fixture that is not JSON yet, which no other change puts back", async () => {
    const confirm = vi.spyOn(globalThis, "confirm").mockReturnValue(false);
    const { store, saved } = fakeStore({ name: "other.mapping.yaml", text: example });
    const user = renderPage(store);
    await openExample(user);
    const expected = () => screen.getByLabelText("Expected output (JSON)") as HTMLTextAreaElement;
    const before = expected().value;
    await user.type(expected(), "{{");
    expect(expected().value).toBe(`${before}{`);
    expect(screen.getByText("Changed since it was opened")).toBeTruthy();

    // A change of an expression redraws the fixture, and the text stays.
    await user.click(screen.getByRole("button", { name: "Edit rows.unit" }));
    await user.type(expressionOf(), " ");
    expect(expected().value).toBe(`${before}{`);
    // The file downloaded has the last JSON that was whole: what was typed since is asked about.
    await user.click(screen.getByRole("button", { name: "Download" }));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(screen.getByText("Changed since it was opened")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Open the example" }));
    expect(confirm.mock.calls).toEqual([[QUESTION]]);

    // Once it is JSON again, it is as the file has it: nothing is left to lose.
    await user.type(expected(), "{Backspace}");
    expect(expected().value).toBe(before);
    confirm.mockReturnValue(true);
    await user.type(expected(), "{{");
    await user.click(screen.getByRole("button", { name: "Open a mapping file" }));
    expect(await screen.findByText("File: other.mapping.yaml")).toBeTruthy();
    expect(expected().value).toBe(before);
  });

  it("are asked about no more once downloaded, unless changed again meanwhile", async () => {
    const confirm = vi.spyOn(globalThis, "confirm").mockReturnValue(false);
    const { store, saved } = fakeStore();
    let finish: () => void = () => {};
    store.save = (file) => {
      saved.push(file);
      return new Promise((resolve) => {
        finish = resolve;
      });
    };
    const user = renderPage(store);
    await change(user);
    await user.click(screen.getByRole("button", { name: "Download" }));
    await user.type(expressionOf(), " ");
    finish();
    await user.click(screen.getByRole("button", { name: "Download" }));
    expect(screen.getByText("Changed since it was opened")).toBeTruthy();
    finish();
    await waitFor(() => expect(screen.queryByText("Changed since it was opened")).toBeNull());
    await user.click(screen.getByRole("button", { name: "Open the example" }));
    expect(confirm).not.toHaveBeenCalled();
  });

  it("are asked about before another page, the sign-out and the end of the tab", async () => {
    const confirm = vi.spyOn(globalThis, "confirm").mockReturnValue(false);
    globalThis.history.replaceState(null, "", "/mappings");
    const history = createBrowserHistory();
    const api = fakeApi();
    render(<App baseUrl="/api" fetch={api.fetch} history={history} language="en" />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("API token"), api.add("reader", "viewer"));
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByRole("button", { name: "Open the example" });
    const closing = () => {
      const event = new Event("beforeunload", { cancelable: true });
      globalThis.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(closing()).toBe(false);
    await change(user);
    expect(closing()).toBe(true);

    const nav = screen.getByRole("navigation", { name: "Main" });
    await user.click(within(nav).getByRole("link", { name: "Messages" }));
    await waitFor(() => expect(confirm.mock.calls).toEqual([[QUESTION]]));
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(expressionOf().value).toBe("quantity.value");

    confirm.mockReturnValue(true);
    await user.click(within(nav).getByRole("link", { name: "Messages" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Messages" })).toBeTruthy();
    expect(closing()).toBe(false);
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    expect(await screen.findByRole("heading", { level: 2, name: "Sign in" })).toBeTruthy();
    expect(confirm).toHaveBeenCalledTimes(3);
    history.destroy();
  }, 10_000);
});

describe("the completion of input paths", () => {
  it("offers the names of the input inside the forEach, and inserts one with the keyboard", async () => {
    const user = renderPage();
    await openExample(user);
    await user.click(screen.getByRole("button", { name: "Edit rows.unit" }));
    const expression = screen.getByRole("textbox", { name: "JSONata expression" });
    expect(screen.queryByRole("listbox")).toBeNull();
    await user.clear(expression);
    await user.type(expression, "quantity.");
    // rows is computed for each of the lines: the names are those of a line.
    const list = screen.getByRole("listbox", { name: "Names of the input" });
    expect(expression.getAttribute("aria-controls")).toBe(list.id);
    expect(
      within(list)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["unit", "value"]);
    expect(screen.getByText("Names offered: 2.")).toBeTruthy();
    // The open list as an accessibility audit sees it (WCAG A and AA; contrast needs a layout).
    const audit = await axe.run(document.documentElement, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"] },
      rules: { "color-contrast": { enabled: false } },
    });
    expect(audit.violations.map((violation) => violation.id)).toEqual([]);
    const first = within(list).getByRole("option", { name: "unit" });
    expect(first.getAttribute("aria-selected")).toBe("true");
    expect(expression.getAttribute("aria-activedescendant")).toBe(first.id);

    await user.keyboard("{ArrowDown}");
    expect(within(list).getByRole("option", { name: "value" }).getAttribute("aria-selected")).toBe(
      "true",
    );
    await user.keyboard("{Enter}");
    expect((expression as HTMLTextAreaElement).value).toBe("quantity.value");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect((expression as HTMLTextAreaElement).selectionStart).toBe("quantity.value".length);
  });

  it("reads $root from the whole input, opens on Ctrl+Space and closes on Escape", async () => {
    const user = renderPage();
    await openExample(user);
    await user.click(screen.getByRole("button", { name: "Edit rows.order_number" }));
    const expression = screen.getByRole("textbox", { name: "JSONata expression" });
    await user.clear(expression);
    await user.type(expression, "$root.parties.");
    const list = screen.getByRole("listbox");
    expect(
      within(list)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["buyer", "shipTo", "supplier"]);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();

    await user.clear(expression);
    expect(screen.queryByRole("listbox")).toBeNull();
    await user.keyboard("{Control>} {/Control}");
    expect(
      within(screen.getByRole("listbox")).getByRole("option", { name: "product" }),
    ).toBeTruthy();
    // Enter inserts the chosen name; when the list is closed, it is a new line again.
    await user.keyboard("{Enter}");
    expect((expression as HTMLTextAreaElement).value).toBe("lineNumber");
    await user.keyboard("{Enter}");
    expect((expression as HTMLTextAreaElement).value).toBe("lineNumber\n");
  });

  it("inserts a name chosen with the pointer", async () => {
    const user = renderPage();
    await openExample(user);
    await user.click(screen.getByRole("button", { name: "Edit rows.gtin" }));
    const expression = screen.getByRole("textbox", { name: "JSONata expression" });
    await user.clear(expression);
    await user.type(expression, "product.s");
    await user.click(screen.getByRole("option", { name: "supplierItemId" }));
    expect((expression as HTMLTextAreaElement).value).toBe("product.supplierItemId");
    expect(document.activeElement).toBe(expression);
  });
});
