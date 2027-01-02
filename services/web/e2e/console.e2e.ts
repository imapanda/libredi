import { expect, test } from "@playwright/test";
import {
  expectNoViolation,
  expectStateWithin,
  openMessages,
  openPage,
  signIn,
  watchErrors,
} from "./support.ts";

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
// A name of this run, so that the specs can run again on a stack that was kept.
const ENDPOINT = `globex-pickup-${Date.now().toString(36)}`;
const COUNTS = "Messages received in the last 7 days, per partner and state";

test.describe.configure({ mode: "serial" });

test.beforeEach(async ({ page }) => {
  await signIn(page);
});

test("the detail of a delivered message: what happened, its documents, its outputs", async ({
  page,
}) => {
  await openMessages(page);
  // The one that was delivered: the script sends the same file again, and that one is a duplicate.
  const delivered = page.getByRole("row").filter({ hasText: "Delivered" });
  await delivered.getByRole("link", { name: ORDER_FILE, exact: true }).first().click();
  await expect(page.getByRole("heading", { level: 1, name: ORDER_FILE })).toBeVisible();

  const timeline = page.getByRole("tabpanel", { name: "What happened" });
  for (const state of ["Parsed", "Validated", "Mapped", "Delivered"]) {
    await expect(timeline.locator("strong", { hasText: new RegExp(`^${state}$`) })).toBeVisible();
  }

  // The check of the file, in a Web Worker, found it as good as the worker of the gateway did.
  const errors = watchErrors(page);
  // One tab change by the keyboard: the tab list has one stop, the arrows move and select.
  await page.getByRole("tab", { name: "What happened" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("tab", { name: "File as received" })).toBeFocused();
  await expect(page.getByRole("tabpanel", { name: "File as received" })).toBeVisible();

  await expect(page.getByText("No problem found", { exact: false })).toBeVisible();
  expect(errors).toEqual([]);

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

test("the messages of a partner are found by its name", async ({ page }) => {
  await openMessages(page);
  await page.getByLabel("Partner", { exact: true }).selectOption({ label: PARTNER });
  await page.getByRole("button", { name: "Show", exact: true }).click();
  await expect(page.getByRole("link", { name: ORDER_FILE, exact: true }).first()).toBeVisible();
  const rows = page.getByRole("table", { name: "Messages" }).locator("tbody tr");
  await expect(rows.filter({ hasNotText: PARTNER })).toHaveCount(0);
});

// An endpoint made in the console is one the connectors can read (#587): it is created with the host
// key it expects wrong, then corrected with the key the server presents, and the test passes.
test("an endpoint is created, changed, and its connection tested", async ({ page }) => {
  await openPage(page, "Endpoints");
  await page.getByRole("button", { name: "New endpoint" }).click();
  const form = page.getByRole("form", { name: "New endpoint" });
  await form.getByLabel("Name", { exact: true }).fill(ENDPOINT);
  await form.getByLabel("Partner", { exact: true }).selectOption({ label: "Second Retail" });
  await form.getByLabel(/^Name or address of the server/).fill("sftp-gateway");
  await form.getByLabel(/^Port/).fill("2022");
  await form.getByLabel(/^User name/).fill("globex");
  const key = form.getByRole("group", { name: /^Private key/ });
  await key.getByLabel("Where the secret is").selectOption("A file of the connectors");
  await key.getByLabel("Path of the file").fill("/srv/partner/keys/globex.key");
  await form.getByLabel(/^Fingerprint/).fill(`SHA256:${"A".repeat(43)} (ED25519)`);
  await form.getByLabel(/^Folder/).fill("/in");
  await expectNoViolation(page, "the form of an endpoint");
  await form.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText(`The endpoint “${ENDPOINT}” is saved.`)).toBeFocused();

  const panel = page.getByRole("region", { name: `Connection test of “${ENDPOINT}”` });
  const run = async () => {
    await page.getByRole("button", { name: `Test the connection to “${ENDPOINT}”` }).click();
    await panel.getByRole("button", { name: "Run the test" }).click();
  };
  await run();
  await expect(panel.getByRole("status")).toContainText("The test failed");
  const presented = panel.getByText(/^Host key presented: /);
  const fingerprint = ((await presented.textContent()) ?? "").replace("Host key presented: ", "");
  expect(fingerprint).toMatch(/^SHA256:/);

  await page.getByRole("button", { name: `Change the endpoint “${ENDPOINT}”` }).click();
  const change = page.getByRole("form", { name: `Change the endpoint “${ENDPOINT}”` });
  await expect(change.getByLabel(/^Port/)).toHaveValue("2022");
  await change.getByLabel(/^Fingerprint/).fill(`${fingerprint} (ED25519)`);
  await change.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText(`The endpoint “${ENDPOINT}” is saved.`)).toBeFocused();
  // The outcome was that of the settings before: it goes when they change.
  await expect(panel).toHaveCount(0);
  await run();
  await expect(panel.getByRole("status")).toContainText("Every step passed");
  await expectNoViolation(page, "the endpoints, a connection tested");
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

test("axe finds no violation of WCAG 2.2 AA, contrast included", async ({ page }) => {
  await expect(page.getByRole("table", { name: COUNTS })).toBeVisible();
  await expectNoViolation(page, "the dashboard");

  await openMessages(page);
  await expect(page.getByRole("link", { name: ORDER_FILE, exact: true }).first()).toBeVisible();
  await expectNoViolation(page, "the list of messages");

  const delivered = page.getByRole("row").filter({ hasText: "Delivered" });
  await delivered.getByRole("link", { name: ORDER_FILE, exact: true }).first().click();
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
