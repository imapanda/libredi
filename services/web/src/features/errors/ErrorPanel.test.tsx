import { ISSUE_CATALOGUE } from "@libredi/edifact";
import { createMemoryHistory } from "@tanstack/react-router";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { App } from "../../App.tsx";
import { I18nProvider, LANGUAGES } from "../../i18n/i18n.tsx";
import { fakeApi } from "../../test-api.ts";
import { DETAIL_MESSAGES } from "../message-detail/messages.ts";
import { VALIDATION_GUIDE_FR } from "./catalogue.fr.ts";
import { MAPPING_GUIDE_EN } from "./catalogue.ts";
import { ErrorPanel } from "./ErrorPanel.tsx";
import { VALID, WRONG_COUNT } from "./fixtures.ts";

async function openMessage(content: string, language: "en" | "fr" = "en") {
  const api = fakeApi();
  const id = api.addMessage({ fileName: "orders.edi" }, content);
  const history = createMemoryHistory({ initialEntries: [`/messages/${id}`] });
  render(<App baseUrl="/api" fetch={api.fetch} history={history} language={language} />);
  const user = userEvent.setup();
  const t = LANGUAGES[language];
  await user.type(screen.getByLabelText(t["login.token"]), api.add("reader", "viewer"));
  await user.click(screen.getByRole("button", { name: t["login.submit"] }));
  // The problems are shown with the file, in its tab.
  await user.click(
    await screen.findByRole("tab", { name: DETAIL_MESSAGES[language]["detail.tab.raw"] }),
  );
  return user;
}

describe("the error panel of a message", () => {
  it("explains a problem in plain words, and points to its segment", async () => {
    const user = await openMessage(WRONG_COUNT);
    const panel = await screen.findByRole("region", { name: "Problems" });
    expect(await within(panel).findByText("Errors: 1. Warnings: 0.")).toBeTruthy();
    const problem = within(panel).getByRole("listitem");
    expect(
      within(problem).getByRole("heading", {
        name: `Error: ${ISSUE_CATALOGUE.UNT_COUNT_MISMATCH.title}`,
      }),
    ).toBeTruthy();
    expect(within(problem).getByText(ISSUE_CATALOGUE.UNT_COUNT_MISMATCH.hint)).toBeTruthy();
    expect(within(problem).getByText("UNT_COUNT_MISMATCH")).toBeTruthy();
    expect(problem.textContent).toContain("Expected3Found4");

    // UNA is the first row of the table, so UNT is the fifth.
    const link = within(problem).getByRole("link", { name: "Segment 5 (UNT)" });
    expect(problem.textContent).toContain("Segment 5 (UNT), element 1");
    await user.click(link);
    const row = document.activeElement as HTMLElement;
    expect(row.tagName).toBe("TR");
    expect(row.textContent).toContain("UNT+4+1'");
    expect(row.className).toContain("has-problem");
    expect(within(row).getByText("Has a problem")).toBeTruthy();
  });

  it("says when the file has no problem, and what was checked", async () => {
    await openMessage(VALID);
    expect(await screen.findByText("No problem found in the file.")).toBeTruthy();
    expect(screen.getByText(/its character set and its envelopes/)).toBeTruthy();
    expect(screen.queryByText("Has a problem")).toBeNull();
  });

  it("says that a cut-off file was not checked past the cut", async () => {
    await openMessage(WRONG_COUNT.slice(0, 60));
    expect(await screen.findByText(/The check stopped at the first problem below/)).toBeTruthy();
    expect(
      screen.getByRole("heading", {
        name: `Error: ${ISSUE_CATALOGUE.UNEXPECTED_END_OF_FILE.title}`,
      }),
    ).toBeTruthy();
  });

  it("speaks French", async () => {
    await openMessage(WRONG_COUNT, "fr");
    const panel = await screen.findByRole("region", { name: "Problèmes" });
    expect(
      await within(panel).findByRole("heading", {
        name: `Erreur : ${VALIDATION_GUIDE_FR.UNT_COUNT_MISMATCH.title}`,
      }),
    ).toBeTruthy();
    expect(within(panel).getByText(VALIDATION_GUIDE_FR.UNT_COUNT_MISMATCH.hint)).toBeTruthy();
    expect(within(panel).getByRole("link", { name: "Segment 5 (UNT)" })).toBeTruthy();
  });

  it("explains a mapping that failed, with its field", () => {
    render(
      <I18nProvider language="en">
        <ErrorPanel
          check={{
            ok: true,
            issues: [],
            issueCount: 0,
            errorCount: 0,
            warningCount: 0,
            complete: true,
          }}
          rows={{ starts: [], shown: 0 }}
          mappingErrors={[
            {
              code: "EXPRESSION_FAILED",
              message: 'Expected a number, found "abc".',
              field: "lines[2].quantity",
              position: 14,
            },
          ]}
        />
      </I18nProvider>,
    );
    const problem = screen.getByRole("listitem");
    expect(
      within(problem).getByRole("heading", {
        name: `Error (Mapping): ${MAPPING_GUIDE_EN.EXPRESSION_FAILED.title}`,
      }),
    ).toBeTruthy();
    expect(problem.textContent).toContain(
      "Field lines[2].quantity, character 14 of the expression",
    );
    expect(within(problem).getByText(MAPPING_GUIDE_EN.EXPRESSION_FAILED.hint)).toBeTruthy();
  });

  it("does not link a problem past the segments the table shows", () => {
    render(
      <I18nProvider language="en">
        <ErrorPanel
          check={{
            ok: true,
            issues: [
              {
                code: "UNT_COUNT_MISMATCH",
                severity: "error",
                message: "m",
                expected: "3",
                found: "4",
                tag: "UNT",
                element: 1,
                component: null,
                offset: 900,
              },
            ],
            issueCount: 1,
            errorCount: 1,
            warningCount: 0,
            complete: true,
          }}
          rows={{ starts: [0, 100, 800], shown: 2 }}
        />
      </I18nProvider>,
    );
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByText(/A segment beyond those shown, element 1/)).toBeTruthy();
  });
});
