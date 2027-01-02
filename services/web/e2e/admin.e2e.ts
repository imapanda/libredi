import { expect, type Page, type Route, test } from "@playwright/test";
import { expectNoViolation, expectStateWithin, openPage, signIn, watchErrors } from "./support.ts";

/*
 * What an administrator does in the console, in a real browser and with the real services: the
 * first-run guide up to a delivered message, the alert settings, a token. Fictitious data only.
 */

test.beforeEach(async ({ page }) => {
  await signIn(page);
});

// Names of this run, so that the specs can run again on a stack that was kept.
const RUN = Date.now().toString(36);
const GUIDE_PARTNER = `Guide Retail ${RUN}`;
const GUIDE_ENDPOINT = `guide-pickup-${RUN}`;
// A GLN of the prefix GS1 keeps for examples (952).
const GUIDE_GLN = `952${String(Date.now()).slice(-10)}`;
const TOKEN = `browser spec ${RUN}`;
const FLOW = `Invoices of the second retailer ${RUN}`;
const INVOICES = `erp-invoices-${RUN}`;

/**
 * Shows the guide as on an empty installation: the lists of test have only what this test makes,
 * and the ERP's endpoint of the stack, which the connectors deliver to. The writes, the services and
 * the answers are the real ones.
 */
async function asEmptyInstallation(page: Page) {
  const ids = new Set<string>();
  const keep = (
    filter: (item: { id: string; name: string; partnerId: string | null }) => boolean,
  ) => {
    return async (route: Route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const response = await route.fetch();
      const body = (await response.json()) as { items: Parameters<typeof filter>[0][] };
      await route.fulfill({ response, json: { ...body, items: body.items.filter(filter) } });
    };
  };
  const mine = (item: { partnerId: string | null }) =>
    item.partnerId !== null && ids.has(item.partnerId);
  await page.route(
    "**/api/environments/test/partners",
    keep((partner) => {
      if (partner.name === GUIDE_PARTNER) ids.add(partner.id);
      return partner.name === GUIDE_PARTNER;
    }),
  );
  await page.route(
    "**/api/environments/test/endpoints",
    keep((endpoint) => endpoint.name === "erp-orders" || endpoint.name === GUIDE_ENDPOINT),
  );
  await page.route("**/api/environments/test/flows", keep(mine));
  // The script promoted its own flow: production has none of the guide's.
  await page.route(
    "**/api/environments/production/flows",
    keep(() => false),
  );
  await page.route("**/api/messages?*", keep(mine));
}

/** Creates an endpoint on the page of the endpoints. */
async function createEndpoint(page: Page, name: string, kind: string, partner: string) {
  await page.getByRole("button", { name: "New endpoint" }).click();
  const form = page.getByRole("form", { name: "New endpoint" });
  await form.getByLabel("Name", { exact: true }).fill(name);
  await form.getByLabel("Kind").selectOption({ label: kind });
  await form.getByLabel("Partner", { exact: true }).selectOption({ label: partner });
  await form.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText(`The endpoint “${name}” is saved.`)).toBeFocused();
}

test("the first-run guide takes an empty installation to a delivered message", async ({ page }) => {
  test.setTimeout(180_000);
  await asEmptyInstallation(page);
  await page.reload();
  const guide = page.getByRole("region", { name: "Get started" });
  const step = guide.locator('li[aria-current="step"]');
  await expect(step.getByRole("heading", { name: "A partner" })).toBeVisible();
  await expectNoViolation(page, "the guide, at its first step");

  await step.getByLabel("Name").fill(GUIDE_PARTNER);
  await step.getByRole("group", { name: "Identifier in test" }).getByLabel("Value").fill(GUIDE_GLN);
  await step.getByRole("button", { name: "Create the partner" }).click();
  await expect(step.getByRole("heading", { name: "An endpoint" })).toBeFocused();

  await step.getByRole("link", { name: "Add an endpoint" }).click();
  await createEndpoint(page, GUIDE_ENDPOINT, "SFTP folder (partner pushes)", GUIDE_PARTNER);

  await openPage(page, "Dashboard");
  await expect(step.getByRole("heading", { name: "A flow from an example" })).toBeVisible();
  await step.getByRole("button", { name: "Create the flow" }).click();
  await expect(step.getByRole("heading", { name: "A test message" })).toBeFocused();

  // The example names the partner of this installation as its sender (#666): it is not refused.
  await step.getByRole("button", { name: "Send the example file po-0100.edi" }).click();
  await expect(guide.getByText("The file po-0100.edi was sent.")).toBeVisible();
  await guide.getByRole("link", { name: "Open the message" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "po-0100.edi" })).toBeVisible();
  await expect(page.locator("dd", { hasText: new RegExp(`^${GUIDE_PARTNER}$`) })).toBeVisible();
  await expectStateWithin(page, "Delivered", 90);

  await openPage(page, "Dashboard");
  await expect(step.getByRole("heading", { name: "Promotion to production" })).toBeVisible();
  await step.getByRole("link", { name: "Review and promote" }).click();
  // Production has the ERP's endpoint, not the partner's: the checks say what to create there.
  await expect(
    page.getByText(`Production has no endpoint named "${GUIDE_ENDPOINT}": create it there first`),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Promote to production" })).toBeDisabled();
  await expectNoViolation(page, "the promotion of a flow");
});

test("a flow is created with what the worker needs, and changed", async ({ page }) => {
  // A file of the ERP does not say which flow it is for: each outbound flow has its own source.
  await openPage(page, "Endpoints");
  await createEndpoint(page, INVOICES, "Local folder", "The ERP");
  await openPage(page, "Flows");
  await page.getByRole("button", { name: "New flow" }).click();
  const form = page.getByRole("form", { name: "New flow" });
  const needs = form.getByText("The worker cannot run this flow yet:");
  await expect(needs).toBeVisible();
  await form.getByLabel("Name", { exact: true }).fill(FLOW);
  await form.getByLabel("Partner", { exact: true }).selectOption({ label: "Second Retail" });
  await form.getByLabel("Direction").selectOption({ label: "Outbound" });
  await form.getByLabel("Message type").fill("INVOIC");
  await form.getByLabel("Association code (optional)").fill(RUN.toUpperCase());
  await form.getByLabel("Source endpoint").selectOption({ label: INVOICES });
  await form.getByLabel("Destination endpoint").selectOption({ label: "globex-sftp" });
  const mapping = (number: number) =>
    form
      .getByRole("group", { name: `Mapping ${number}` })
      .getByRole("combobox", { name: "Mapping", exact: true });
  await mapping(1).selectOption({ index: 1 });
  await form.getByRole("button", { name: "Add a mapping" }).click();
  await expect(mapping(2)).toBeFocused();
  await mapping(2).selectOption({ index: 2 });
  await form
    .getByLabel("Take it from a file")
    .setInputFiles("examples/flows/csv-to-desadv/despatch.csv.yaml");
  await expect(form.getByLabel("ERP format (YAML or JSON)")).toHaveValue(/format: csv/);
  await form.getByLabel("Sender: your identifier").fill("9520000000035");
  await form.getByLabel("Recipient: the partner's identifier").fill("9520000000028");
  await expect(needs).toHaveCount(0);
  await expectNoViolation(page, "the form of an outbound flow");
  await form.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText(`“${FLOW}” is saved.`)).toBeFocused();

  const edit = page.getByRole("button", {
    name: `Change the flow “${FLOW}”`,
  });
  await edit.click();
  const change = page.getByRole("form", { name: /^Change the flow/ });
  await expect(change.getByLabel("Sender: your identifier")).toHaveValue("9520000000035");
  await expect(change.getByRole("group", { name: "Mapping 2" })).toBeVisible();
  await change.getByLabel("After each segment").selectOption({ label: "A line feed (LF)" });
  await change.getByRole("button", { name: "Save" }).click();
  const row = page.getByRole("row", { name: new RegExp(FLOW) });
  // Everything else is as it was: the worker can still run it.
  await expect(row).not.toContainText("The worker cannot run this flow yet:");
  await edit.click();
  await expect(change.getByLabel("After each segment")).toHaveValue("lf");
  await change.getByRole("button", { name: "Cancel" }).click();
});

test("the alert settings of an environment are saved, and kept", async ({ page }) => {
  await openPage(page, "Alerts");
  await page.getByLabel("Environment", { exact: true }).selectOption({ label: "Production" });
  const saved = page.getByRole("region", { name: "Saved for this environment" });
  await expect(saved.getByText("Loading the saved settings…")).toHaveCount(0);
  await saved.getByRole("button", { name: "Add an email channel" }).click();
  await saved.getByLabel(/^Addresses, one per line/).fill("edi-team@example.org");
  await saved.getByLabel("Endpoint of the connectors that sends it").fill("alerts-mail");
  await expectNoViolation(page, "the alert settings, with a channel");
  await saved.getByRole("button", { name: "Save" }).click();
  const shown = "Email to edi-team@example.org, through the endpoint alerts-mail";
  await expect(saved.getByText(shown)).toBeVisible();
  await page.reload();
  await page.getByLabel("Environment", { exact: true }).selectOption({ label: "Production" });
  await expect(saved.getByText(shown)).toBeVisible();
  // No endpoint of the stack sends mail: the channel goes, and the alerts are off.
  await saved.getByRole("button", { name: "Remove channel 1" }).click();
  await saved.getByRole("button", { name: "Save" }).click();
  await expect(saved.getByText(shown)).toHaveCount(0);
});

test("a token is created, shown once, and revoked", async ({ page }) => {
  await openPage(page, "API tokens");
  await page.getByLabel("Name", { exact: true }).fill(TOKEN);
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await expectNoViolation(page, "a token just created");
  await page.getByRole("button", { name: "I have copied it" }).click();
  const row = page.getByRole("rowheader", { name: TOKEN });
  await expect(row).toBeFocused();
  page.once("dialog", (dialog) => void dialog.accept());
  await page.getByRole("button", { name: `Revoke the token “${TOKEN}”` }).click();
  await expect(
    page.getByRole("row").filter({ has: row }).getByText("Revoked", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText(`The token “${TOKEN}” is revoked: it no longer works.`),
  ).toBeFocused();
});

test("unsaved changes of a mapping are not lost without a question", async ({ page }) => {
  await openPage(page, "Mappings");
  const errors = watchErrors(page);
  await page.getByRole("button", { name: "Open the example" }).click();
  // The preview runs in a Web Worker, which the policy of the page lets start (#673).
  await expect(page.getByText("The output is what the fixture expects.")).toBeVisible();
  await page.getByRole("button", { name: "Edit rows.unit", exact: true }).click();
  const expression = page.getByRole("textbox", { name: "JSONata expression" });
  await expression.fill("quantity.value");
  const questions: string[] = [];
  let agree = false;
  page.on("dialog", (dialog) => {
    questions.push(dialog.message());
    void (agree ? dialog.accept() : dialog.dismiss());
  });
  await page.getByRole("link", { name: "Messages", exact: true }).click();
  await page.goBack();
  expect(questions).toHaveLength(2);
  await expect(expression).toHaveValue("quantity.value");
  agree = true;
  await page.getByRole("link", { name: "Messages", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Messages" })).toBeVisible();
  expect(errors).toEqual([]);
});
