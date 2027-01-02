import { createMemoryHistory } from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import axe from "axe-core";
import { describe, expect, it } from "vitest";
import { App } from "./App.tsx";
import { BULK_MESSAGES } from "./features/bulk-replay/messages.ts";
import { ENDPOINTS_MESSAGES } from "./features/endpoints/messages.ts";
import { VALID } from "./features/errors/fixtures.ts";
import { FLOWS_MESSAGES } from "./features/flows/messages.ts";
import { MAPPINGS_MESSAGES } from "./features/mappings/messages.ts";
import { DETAIL_MESSAGES } from "./features/message-detail/messages.ts";
import { LANGUAGES, type Language } from "./i18n/i18n.tsx";
import { fakeApi } from "./test-api.ts";

/*
 * An automatic accessibility audit of every page of the console, in each language, with axe-core:
 * names of controls and landmarks, roles and their states, headings, tables, labels of the forms,
 * the language of the document. What it cannot judge is checked by a person (README of the
 * service): contrast, which jsdom cannot compute without layout, and how a screen reader reads a
 * page. The rules are those of WCAG 2.2 A and AA, and the best practices of axe.
 */

const RULES = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"];

async function audit(): Promise<string[]> {
  const result = await axe.run(document.documentElement, {
    runOnly: { type: "tag", values: RULES },
    rules: {
      // Needs the rendered layout, which jsdom does not have.
      "color-contrast": { enabled: false },
      "color-contrast-enhanced": { enabled: false },
    },
  });
  return result.violations.flatMap((violation) =>
    violation.nodes.map((node) => `${violation.id}: ${node.target.join(" ")}: ${violation.help}`),
  );
}

function seed() {
  const api = fakeApi();
  const stamp = { createdAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-01T10:00:00.000Z" };
  api.config.partners.push({
    id: "1",
    environment: "test",
    name: "Retailer",
    active: true,
    identifiers: [],
    ...stamp,
  });
  api.config.endpoints.push({
    id: "2",
    environment: "test",
    partnerId: "1",
    name: "erp drop",
    kind: "sftp-folder",
    settings: { folder: "/in" },
    enabled: true,
    ...stamp,
  });
  api.config.mappings.push({
    id: "7",
    name: "orders in",
    latestVersion: 2,
    createdAt: stamp.createdAt,
  });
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
        error: { code: "EDI-STRUCTURE-001", message: "The interchange is not closed." },
        acknowledged: null,
      },
    });
  }
  api.addMessage({ fileName: "orders.edi" });
  api.addMessage({ fileName: "again.edi", state: "duplicate" });
  return api;
}

const PAGES: {
  path: string;
  heading: (t: (typeof LANGUAGES)[Language]) => string;
  form?: keyof (typeof LANGUAGES)["en"];
  /** False for a page that loads nothing from the api. */
  loads?: false;
}[] = [
  { path: "/", heading: (t) => t["nav.dashboard"] },
  { path: "/messages", heading: (t) => t["nav.messages"] },
  { path: "/partners", heading: (t) => t["nav.partners"], form: "partners.new" },
  { path: "/endpoints", heading: (t) => t["nav.endpoints"], form: "endpoints.new" },
  { path: "/flows", heading: (t) => t["nav.flows"], form: "flows.new" },
  { path: "/alerts", heading: (t) => t["alerts.title"] },
  { path: "/tokens", heading: (t) => t["nav.tokens"] },
  { path: "/about", heading: (t) => t["nav.about"], loads: false },
];

async function signIn(
  language: Language,
  role: "admin" | "viewer" | "operator",
  path: string,
  prepare: (api: ReturnType<typeof fakeApi>) => void = () => {},
) {
  const t = LANGUAGES[language];
  const api = seed();
  prepare(api);
  const history = createMemoryHistory({ initialEntries: [path] });
  render(<App baseUrl="/api" fetch={api.fetch} history={history} language={language} />);
  const user = userEvent.setup();
  await user.type(screen.getByLabelText(t["login.token"]), api.add("someone", role));
  await user.click(screen.getByRole("button", { name: t["login.submit"] }));
  return { api, user };
}

/** Waits until every query has answered: no loading status is left. */
async function settled() {
  await waitFor(() =>
    expect(
      screen.queryAllByRole("status").filter((status) => /…/.test(status.textContent ?? "")),
    ).toEqual([]),
  );
}

describe.each(Object.keys(LANGUAGES) as Language[])("accessibility, %s", (language) => {
  const t = LANGUAGES[language];

  it("the sign-in page", async () => {
    const api = seed();
    render(
      <App baseUrl="/api" fetch={api.fetch} history={createMemoryHistory()} language={language} />,
    );
    await screen.findByRole("heading", { level: 2, name: t["login.title"] });
    expect(document.documentElement.lang).toBe(language);
    expect(await audit()).toEqual([]);
  });

  it.each(PAGES)("$path, for an administrator", async ({ path, heading, form }) => {
    const { user } = await signIn(language, "admin", path);
    await screen.findByRole("heading", { level: 1, name: heading(t) });
    await settled();
    expect(await audit()).toEqual([]);
    if (form !== undefined) {
      await user.click(await screen.findByRole("button", { name: t[form] }));
      expect(await audit()).toEqual([]);
    }
  });

  it.each(PAGES)("$path, for a viewer", async ({ path, heading }) => {
    await signIn(language, "viewer", path);
    await screen.findByRole("heading", { level: 1, name: heading(t) });
    await settled();
    expect(await audit()).toEqual([]);
  });

  it("the form of an endpoint to change, with a setting of each type and a problem", async () => {
    const e = ENDPOINTS_MESSAGES[language];
    const { user } = await signIn(language, "admin", "/endpoints", (api) => {
      api.config.endpoints[0] = {
        ...(api.config.endpoints[0] as (typeof api.config.endpoints)[number]),
        kind: "sftp-remote",
        settings: {
          host: "sftp.example.com",
          password: { stored: "password" },
          token: { env: "TOKEN" },
          folder: "/in",
          retries: 3,
          verbose: false,
          hostKeyAlgorithms: ["ssh-ed25519"],
        },
      };
    });
    const name = e["endpointForm.edit"].replace("{name}", "erp drop");
    await user.click(await screen.findByRole("button", { name }));
    const form = screen.getByRole("form", { name });
    expect(within(form).getAllByLabelText(e["endpointForm.other.name"])).toHaveLength(5);
    expect(await audit()).toEqual([]);
    await user.clear(
      within(form).getByLabelText(e["endpointForm.other.value"], { selector: "textarea" }),
    );
    await user.click(within(form).getByRole("button", { name: t["form.save"] }));
    await within(form).findByRole("alert");
    expect(await audit()).toEqual([]);
  });

  it("the form of an outbound flow, with what it still needs, and a problem", async () => {
    const f = FLOWS_MESSAGES[language];
    const { user } = await signIn(language, "admin", "/flows");
    await user.click(await screen.findByRole("button", { name: t["flows.new"] }));
    await user.selectOptions(screen.getByLabelText(t["flows.field.direction"]), "outbound");
    await user.click(screen.getByRole("button", { name: f["flowForm.addStep"] }));
    // The queries read a non-breaking space as a space.
    expect(screen.getByText(f["flowForm.needs"].replace("\u00a0", " "))).toBeTruthy();
    expect(await audit()).toEqual([]);
    await user.type(screen.getByLabelText(t["flows.column.name"]), "x");
    await user.selectOptions(screen.getByLabelText(t["flows.column.partner"]), "1");
    await user.type(screen.getByLabelText(f["flowForm.format"]), "x");
    await user.click(screen.getByRole("button", { name: t["form.save"] }));
    await screen.findByText(f["flowForm.problem.formatYaml"]);
    expect(await audit()).toEqual([]);
  });

  it("the detail of a message, with its file segment by segment", async () => {
    const d = DETAIL_MESSAGES[language];
    const api = seed();
    const id = api.addMessage({ fileName: "detail.edi" }, "UNB+UNOC:3+A+B'UNZ+0+1'");
    const history = createMemoryHistory({ initialEntries: [`/messages/${id}`] });
    render(<App baseUrl="/api" fetch={api.fetch} history={history} language={language} />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText(t["login.token"]), api.add("someone", "viewer"));
    await user.click(screen.getByRole("button", { name: t["login.submit"] }));
    await screen.findByRole("heading", { level: 1, name: "detail.edi" });
    await screen.findByText(d["detail.event.received"]);
    expect(await audit()).toEqual([]);
    await user.click(screen.getByRole("tab", { name: d["detail.tab.raw"] }));
    await screen.findByRole("table", { name: t["message.raw"] });
    expect(await audit()).toEqual([]);
  });

  it("the detail of a message, with each of its four tabs selected", async () => {
    const d = DETAIL_MESSAGES[language];
    const api = seed();
    const id = api.addMessage({ fileName: "detail.edi", state: "delivered" }, VALID);
    const tree = api.addFile('{"message":{"type":"ORDERS"},"BGM":{"documentNameCode":"220"}}');
    const output = api.addFile("number;date\nPO1;2030-10-15\n");
    api.histories.set(id, {
      error: null,
      transitions: [
        {
          from: "received",
          to: "parsed",
          at: "2030-10-15T08:00:01.000Z",
          component: "worker",
          flowId: "7",
          mappingVersions: ["orders-in@2"],
          mappings: [],
          error: null,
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
              receipt: {
                kind: "as2-mdn",
                messageId: "<0123456789abcdef0123456789abcdef@libredi>",
                disposition: "automatic-action/MDN-sent-automatically; processed",
                mic: "47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=, sha-256",
                at: "2030-10-15T08:00:04.000Z",
              },
            },
          ],
        },
      ],
    });
    const history = createMemoryHistory({ initialEntries: [`/messages/${id}`] });
    render(<App baseUrl="/api" fetch={api.fetch} history={history} language={language} />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText(t["login.token"]), api.add("someone", "viewer"));
    await user.click(screen.getByRole("button", { name: t["login.submit"] }));
    await screen.findByRole("heading", { level: 1, name: "detail.edi" });

    await screen.findByText(d["detail.event.received"]);
    expect(await audit()).toEqual([]);

    await user.click(screen.getByRole("tab", { name: d["detail.tab.raw"] }));
    await screen.findByRole("table", { name: t["message.raw"] });
    expect(await audit()).toEqual([]);

    await user.click(screen.getByRole("tab", { name: d["detail.tab.documents"] }));
    const documents = screen.getByRole("tabpanel", { name: d["detail.tab.documents"] });
    // The only document is open at once: wait for it to be read.
    await within(documents).findByRole("region", { name: d["detail.documents.edifactIn"] });
    await waitFor(() =>
      expect(within(documents).queryByText(d["detail.documents.loading"])).toBeNull(),
    );
    expect(await audit()).toEqual([]);

    await user.click(screen.getByRole("tab", { name: d["detail.tab.outputs"] }));
    const outputs = screen.getByRole("tabpanel", { name: d["detail.tab.outputs"] });
    await user.click(
      within(outputs).getByRole("button", {
        name: d["detail.outputs.show"].replace("{name}", "orders-1.csv"),
      }),
    );
    await waitFor(() => expect(outputs.querySelector("pre")).not.toBeNull());
    await user.click(within(outputs).getByText(d["detail.receipt"]));
    expect(await audit()).toEqual([]);
  });

  it("the list of messages, for an operator, with a message selected and the replay to confirm", async () => {
    const b = BULK_MESSAGES[language];
    const { user } = await signIn(language, "operator", "/messages", (api) => {
      api.addMessage({ fileName: "failed.edi", state: "failed" });
    });
    await user.click(
      await screen.findByRole("checkbox", {
        name: b["bulk.select"].replace("{name}", "failed.edi"),
      }),
    );
    expect(await audit()).toEqual([]);
    await user.click(
      screen.getByRole("button", { name: b["bulk.review"].replace("{count}", "1") }),
    );
    await screen.findByRole("heading", { level: 3 });
    expect(await audit()).toEqual([]);
  });

  it("the mapping editor: a mapping, its preview, a field with an error", async () => {
    const m = MAPPINGS_MESSAGES[language];
    const api = seed();
    const history = createMemoryHistory({ initialEntries: ["/mappings"] });
    render(<App baseUrl="/api" fetch={api.fetch} history={history} language={language} />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText(t["login.token"]), api.add("someone", "viewer"));
    await user.click(screen.getByRole("button", { name: t["login.submit"] }));
    await screen.findByRole("heading", { level: 1, name: t["nav.mappings"] });
    expect(await audit()).toEqual([]);

    await user.click(screen.getByRole("button", { name: m["mappings.file.example"] }));
    await screen.findByText(m["mappings.preview.pass"], {}, { timeout: 3000 });
    expect(await audit()).toEqual([]);

    await user.click(
      screen.getByRole("button", { name: m["mappings.edit"].replace("{field}", "rows.unit") }),
    );
    const expression = screen.getByLabelText(m["mappings.editor.expression"]);
    await user.clear(expression);
    await user.type(expression, "quantity.unit +");
    expect(expression.getAttribute("aria-invalid")).toBe("true");
    expect(await audit()).toEqual([]);
  }, 10_000);

  it("a created token, shown once", async () => {
    const { user } = await signIn(language, "admin", "/tokens");
    await screen.findByRole("table");
    await user.type(screen.getByLabelText(t["tokens.create.name"]), "erp import");
    await user.click(screen.getByRole("button", { name: t["tokens.create.submit"] }));
    await screen.findByRole("heading", { name: t["tokens.created.title"] });
    expect(await audit()).toEqual([]);
  });

  it.each(PAGES.slice(1).filter((page) => page.loads !== false))(
    "$path, when its data cannot be loaded",
    async ({ path, heading }) => {
      const api = seed();
      // A 400 is not retried: the page shows its error at once.
      api.setFailing(400);
      const history = createMemoryHistory({ initialEntries: [path] });
      render(<App baseUrl="/api" fetch={api.fetch} history={history} language={language} />);
      const user = userEvent.setup();
      await user.type(screen.getByLabelText(t["login.token"]), api.add("someone", "admin"));
      await user.click(screen.getByRole("button", { name: t["login.submit"] }));
      await screen.findByRole("heading", { level: 1, name: heading(t) });
      await screen.findAllByRole("alert");
      expect(await audit()).toEqual([]);
    },
  );

  it("the dashboard with the first-run guide, at its first step and at the test message", async () => {
    // An empty installation: the partner form, with the production fields shown.
    const empty = fakeApi();
    const history = createMemoryHistory({ initialEntries: ["/"] });
    const first = render(
      <App baseUrl="/api" fetch={empty.fetch} history={history} language={language} />,
    );
    const user = userEvent.setup();
    await user.type(screen.getByLabelText(t["login.token"]), empty.add("someone", "admin"));
    await user.click(screen.getByRole("button", { name: t["login.submit"] }));
    await screen.findByRole("heading", { level: 3, name: t["firstRun.partner.title"] });
    await settled();
    expect(await audit()).toEqual([]);
    await user.click(screen.getByLabelText(t["firstRun.partner.alsoProduction"]));
    expect(await audit()).toEqual([]);
    first.unmount();
    sessionStorage.clear();

    // A partner, its endpoint and the ERP's, and a flow, no message yet: the step of the test
    // message.
    const api = fakeApi();
    api.config.partners.push(...seed().config.partners);
    api.config.endpoints.push(...seed().config.endpoints, {
      id: "3",
      environment: "test",
      partnerId: null,
      name: "erp orders",
      kind: "local-folder",
      settings: {},
      enabled: true,
      createdAt: "2026-11-01T10:00:00.000Z",
      updatedAt: "2026-11-01T10:00:00.000Z",
    } as (typeof api.config.endpoints)[number]);
    api.config.flows.push({
      id: "30",
      environment: "test",
      partnerId: "1",
      name: "Distributor orders to the ERP",
      direction: "inbound",
      syntax: "edifact",
      messageType: "ORDERS",
      messageVersion: "D.96A",
      associationCode: "",
      sourceEndpointId: "2",
      destinationEndpointId: "3",
      validation: "strict",
      acknowledgement: "none",
      settings: {},
      enabled: true,
      mappings: [],
      createdAt: "2026-11-01T10:00:00.000Z",
      updatedAt: "2026-11-01T10:00:00.000Z",
    });
    const again = createMemoryHistory({ initialEntries: ["/"] });
    render(<App baseUrl="/api" fetch={api.fetch} history={again} language={language} />);
    await user.type(screen.getByLabelText(t["login.token"]), api.add("someone", "admin"));
    await user.click(screen.getByRole("button", { name: t["login.submit"] }));
    await screen.findByRole("heading", { level: 3, name: t["firstRun.message.title"] });
    await settled();
    expect(document.querySelector('[aria-current="step"] h3')?.textContent).toBe(
      t["firstRun.message.title"],
    );
    expect(await audit()).toEqual([]);
  });

  it("the console when the API cannot be reached", async () => {
    const api = seed();
    sessionStorage.setItem("libredi.token", api.add("someone", "viewer"));
    api.setOffline(true);
    render(
      <App baseUrl="/api" fetch={api.fetch} history={createMemoryHistory()} language={language} />,
    );
    await screen.findByRole("alert");
    expect(await audit()).toEqual([]);
    sessionStorage.clear();
  });
});
