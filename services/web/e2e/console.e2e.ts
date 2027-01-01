import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";

/*
 * The newest features of the console in a real browser, against the stack of
 * scripts/e2e-compose.sh (E2E_CONSOLE=1): the fictitious ORDERS po-0100.edi was delivered as a CSV
 * in the ERP's folder, and the script left a message that stopped (stopped-po-0100.edi). Each test
 * signs in through the form, as a person does. Fictitious data only.
 */

// The names the SFTP gateway gives: the user and the path of the upload.
const ORDER_FILE = "retail:/in/po-0100.edi";
const STOPPED_FILE = "stopped-po-0100.edi";
// The order number of the fixture (BGM), which the CSV carries.
const ORDER_NUMBER = "PO-0100";
const PARTNER = "Sample Retail";
const COUNTS = "Messages received in the last 7 days, per partner and state";

test.describe.configure({ mode: "serial" });

async function signIn(page: Page) {
  const token = process.env["LIBREDI_E2E_TOKEN"];
  if (token === undefined || token === "") throw new Error("LIBREDI_E2E_TOKEN is not set");
  await page.goto("/");
  await page.getByLabel("API token").fill(token);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
}

async function openMessages(page: Page) {
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "Messages" })
    .click();
  await expect(page.getByRole("heading", { level: 1, name: "Messages" })).toBeVisible();
}

/** The state shown on the page of a message; the page is reloaded until it is the one expected. */
async function expectStateWithin(page: Page, state: string, seconds: number) {
  const shown = page.locator("dd", { hasText: new RegExp(`^${state}$`) });
  await expect(async () => {
    await page.reload();
    await expect(shown).toBeVisible({ timeout: 3_000 });
  }).toPass({ intervals: [2_000], timeout: seconds * 1_000 });
}

test.beforeEach(async ({ page }) => {
  await signIn(page);
});

test("the detail of a delivered message: what happened, its documents, its outputs", async ({
  page,
}) => {
  await openMessages(page);
  await page.getByRole("link", { name: ORDER_FILE, exact: true }).first().click();
  await expect(page.getByRole("heading", { level: 1, name: ORDER_FILE })).toBeVisible();

  const timeline = page.getByRole("tabpanel", { name: "What happened" });
  for (const state of ["Parsed", "Validated", "Mapped", "Delivered"]) {
    await expect(timeline.locator("strong", { hasText: new RegExp(`^${state}$`) })).toBeVisible();
  }

  // One tab change by the keyboard: the tab list has one stop, the arrows move and select.
  await page.getByRole("tab", { name: "What happened" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("tab", { name: "File as received" })).toBeFocused();
  await expect(page.getByRole("tabpanel", { name: "File as received" })).toBeVisible();

  await page.getByRole("tab", { name: "Documents" }).click();
  const documents = page.getByRole("tabpanel", { name: "Documents" });
  const edifact = documents.getByRole("region", { name: "EDIFACT message, read from the file" });
  const canonical = documents.getByRole("region", {
    name: "Canonical document, given by the mappings",
  });
  await expect(
    edifact.getByRole("list", { name: "EDIFACT message, read from the file, as a tree" }),
  ).toBeVisible();
  await expect(
    canonical.getByRole("list", { name: "Canonical document, given by the mappings, as a tree" }),
  ).toBeVisible();

  await page.getByRole("tab", { name: "Outputs" }).click();
  const outputs = page.getByRole("tabpanel", { name: "Outputs" });
  const table = outputs.getByRole("table", { name: /^Output 1, written on/ });
  await expect(table.getByRole("row")).toHaveCount(2);
  await table.getByRole("button", { name: /^Show orders-.*\.csv$/ }).click();
  await expect(table.locator("pre")).toContainText(ORDER_NUMBER);
});

test("a message that stopped is sent back with the versions of its flow", async ({ page }) => {
  await openMessages(page);
  const row = page.getByRole("row", { name: new RegExp(STOPPED_FILE) });
  await expect(row).toContainText("Failed");
  await expect(row).toContainText("Processing stopped: the worker gave up after its retries");

  await page.getByRole("link", { name: STOPPED_FILE, exact: true }).click();
  const why = page.getByRole("region", { name: "Why it failed" });
  await expect(why).toContainText("PROCESSING_STOPPED");
  await expect(why).toContainText("The worker gave up on this message after its retries");

  const replay = page.getByRole("region", { name: "Replay" });
  await expect(replay.getByRole("radio", { name: "Those its flow runs now" })).toBeChecked();
  await replay.getByRole("button", { name: "Replay in test" }).click();
  await expect(replay.getByRole("status")).toContainText("Replayed as a new message:");
  await replay.getByRole("status").getByRole("link").click();

  await expect(page.getByRole("heading", { level: 1, name: STOPPED_FILE })).toBeVisible();
  await expectStateWithin(page, "Delivered", 60);
});

test("delivered messages are replayed in bulk from the list", async ({ page }) => {
  await openMessages(page);
  await page.getByLabel("State", { exact: true }).selectOption({ label: "Delivered" });
  await page.getByRole("button", { name: "Show", exact: true }).click();
  await page.getByRole("checkbox", { name: `Select ${ORDER_FILE}`, exact: true }).check();

  const bulk = page.getByRole("region", { name: "Replay the selected messages" });
  await expect(bulk.getByRole("radio", { name: "Those its flow runs now" })).toBeChecked();
  await bulk.getByRole("checkbox", { name: /their files will be delivered again/ }).check();
  await bulk.getByRole("button", { name: "Review the replay (selected: 1)" }).click();
  await expect(bulk).toContainText("Messages to replay: 1.");
  await bulk.getByRole("button", { name: "Replay now (1)" }).click();
  await expect(bulk).toContainText("Replayed: 1.");

  // The link of the ORDERS's replay, by its line: not any link the region may hold.
  await bulk
    .getByRole("listitem")
    .filter({ hasText: `${ORDER_FILE} replayed as` })
    .getByRole("link")
    .click();
  await expectStateWithin(page, "Delivered", 60);
});

test("the dashboard counts the messages of the partner per state", async ({ page }) => {
  const table = page.getByRole("table", { name: COUNTS });
  await expect(table).toBeVisible();
  const headers = await table.getByRole("columnheader").allTextContents();
  const column = headers.indexOf("Delivered");
  expect(column).toBeGreaterThan(0);
  const row = table
    .getByRole("row")
    .filter({ has: page.getByRole("rowheader", { name: PARTNER }) });
  // The first header is the partner's, a row header: the cells start with the first state.
  const delivered = row.getByRole("cell").nth(column - 1);
  await expect(delivered).toHaveText(/^\d+$/);
  expect(Number(await delivered.textContent())).toBeGreaterThanOrEqual(1);
});

// WCAG 2.0 to 2.2, A and AA, in the real browser: the contrast of colours is measured there, which
// jsdom cannot do.
const WCAG = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];

async function expectNoViolation(page: Page, what: string) {
  const { violations } = await new AxeBuilder({ page }).withTags(WCAG).analyze();
  const found = violations.map(
    (violation) =>
      `${violation.id}: ${violation.help}\n${violation.nodes
        .map((node) => `  ${node.target.join(" ")}\n    ${node.failureSummary ?? ""}`)
        .join("\n")}`,
  );
  expect(found, `axe on ${what}`).toEqual([]);
}

test("axe finds no violation of WCAG 2.2 AA, contrast included", async ({ page }) => {
  await expect(page.getByRole("table", { name: COUNTS })).toBeVisible();
  await expectNoViolation(page, "the dashboard");

  await openMessages(page);
  await expect(page.getByRole("link", { name: ORDER_FILE, exact: true }).first()).toBeVisible();
  await expectNoViolation(page, "the list of messages");

  await page.getByRole("link", { name: ORDER_FILE, exact: true }).first().click();
  await expect(page.getByRole("heading", { level: 1, name: ORDER_FILE })).toBeVisible();
  const timeline = page.getByRole("tabpanel", { name: "What happened" });
  await expect(timeline.locator("strong", { hasText: /^Delivered$/ })).toBeVisible();
  await expectNoViolation(page, "the message, what happened");

  await page.getByRole("tab", { name: "File as received" }).click();
  await expect(
    page.getByRole("tabpanel", { name: "File as received" }).locator("tbody tr").first(),
  ).toBeVisible();
  await expectNoViolation(page, "the message, the file as received");

  await page.getByRole("tab", { name: "Documents" }).click();
  const documents = page.getByRole("tabpanel", { name: "Documents" });
  await expect(documents.getByRole("list", { name: /, as a tree$/ }).first()).toBeVisible();
  await expectNoViolation(page, "the message, its documents");

  await page.getByRole("tab", { name: "Outputs" }).click();
  const outputs = page.getByRole("tabpanel", { name: "Outputs" });
  await outputs.getByRole("button", { name: /^Show orders-.*\.csv$/ }).click();
  await expect(outputs.locator("pre")).toBeVisible();
  await expectNoViolation(page, "the message, its outputs");

  // The page of a message that stopped: its failure and the replay form.
  await openMessages(page);
  await page
    .getByRole("row", { name: /Failed/ })
    .getByRole("link", { name: STOPPED_FILE, exact: true })
    .click();
  await expect(page.getByRole("region", { name: "Why it failed" })).toBeVisible();
  await expectNoViolation(page, "the message that stopped");
});
