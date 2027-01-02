import AxeBuilder from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";

/* What the specs of the console share: the sign-in, the navigation, and axe in the real browser. */

/** What the page's code or its Content Security Policy (Trusted Types included) refuses. */
export function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (/Content Security Policy|TrustedScript|TrustedHTML/.test(message.text())) {
      errors.push(message.text());
    }
  });
  return errors;
}

/** Signs in through the form, as a person does, with the admin token of the run. */
export async function signIn(page: Page) {
  const token = process.env["LIBREDI_E2E_TOKEN"];
  if (token === undefined || token === "") throw new Error("LIBREDI_E2E_TOKEN is not set");
  await page.goto("/");
  await page.getByLabel("API token").fill(token);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
}

/** Opens a page from the navigation, by its name there, which is its heading too. */
export async function openPage(page: Page, name: string) {
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name, exact: true })
    .click();
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
}

export const openMessages = (page: Page) => openPage(page, "Messages");

/** The state shown on the page of a message; the page is reloaded until it is the one expected. */
export async function expectStateWithin(page: Page, state: string, seconds: number) {
  const shown = page.locator("dd", { hasText: new RegExp(`^${state}$`) });
  await expect(async () => {
    await page.reload();
    await expect(shown).toBeVisible({ timeout: 3_000 });
  }).toPass({ intervals: [2_000], timeout: seconds * 1_000 });
}

// WCAG 2.0 to 2.2, A and AA, in the real browser: the contrast of colours is measured there, which
// jsdom cannot do.
const WCAG = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

/** Every violation of a state of the page; the test goes on, so that one run tells them all. */
export async function expectNoViolation(page: Page, what: string) {
  const { violations } = await new AxeBuilder({ page }).withTags(WCAG).analyze();
  const found = violations.map(
    (violation) =>
      `${violation.id}: ${violation.help}\n${violation.nodes
        .map((node) => `  ${node.target.join(" ")}\n    ${node.failureSummary ?? ""}`)
        .join("\n")}`,
  );
  expect.soft(found, `axe on ${what}`).toEqual([]);
}
