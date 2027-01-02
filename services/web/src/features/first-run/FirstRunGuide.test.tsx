import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createMemoryHistory } from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { App } from "../../App.tsx";
import type { ApiToken } from "../../session.tsx";
import { fakeApi } from "../../test-api.ts";
import { EXAMPLES, readMapping } from "./examples.ts";

type Api = ReturnType<typeof fakeApi>;

const stamp = { createdAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-01T10:00:00.000Z" };
const original = (...path: string[]) =>
  readFileSync(join(process.cwd(), "../../examples/flows", ...path));

function seedPartner(api: Api) {
  api.config.partners.push({
    id: "1",
    environment: "test",
    name: "Retailer",
    active: true,
    identifiers: [{ scheme: "gln", qualifier: "14", value: "9520000000011" }],
    ...stamp,
  });
}
/** The partner's endpoint, and (unless asked not to) one of the ERP: a flow needs both. */
function seedEndpoint(api: Api, erp = true) {
  api.config.endpoints.push({
    id: "2",
    environment: "test",
    partnerId: "1",
    name: "retailer drop",
    kind: "sftp-folder",
    settings: { folder: "/in" },
    enabled: true,
    ...stamp,
  });
  if (erp) {
    api.config.endpoints.push({
      id: "3",
      environment: "test",
      partnerId: null,
      name: "erp orders",
      kind: "local-folder",
      settings: { folder: "/srv/erp/in" },
      enabled: true,
      ...stamp,
    } as (typeof api.config.endpoints)[number]);
  }
}
function seedFlow(api: Api) {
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
    ...stamp,
  });
}
/** The flow of the outbound example, from the ERP's endpoint (or none) to the partner's. */
function seedOutboundFlow(api: Api, sourceEndpointId: string | null = "3") {
  seedFlow(api);
  const flow = api.config.flows[0];
  if (flow !== undefined) {
    Object.assign(flow, {
      name: EXAMPLES[1]?.flowName ?? "",
      direction: "outbound",
      messageType: "DESADV",
      associationCode: "EAN007",
      sourceEndpointId,
      destinationEndpointId: "2",
    });
  }
}

async function open(
  api: Api,
  role: "admin" | "operator" | "viewer" = "admin",
  environments: ApiToken["environments"] = ["test", "production"],
  signedIn = false,
) {
  const history = createMemoryHistory({ initialEntries: ["/"] });
  const view = render(<App baseUrl="/api" fetch={api.fetch} history={history} language="en" />);
  const user = userEvent.setup();
  if (!signedIn) {
    await user.type(screen.getByLabelText("API token"), api.add("someone", role, environments));
    await user.click(screen.getByRole("button", { name: "Sign in" }));
  }
  await screen.findByRole("heading", { level: 1, name: "Dashboard" });
  return { user, view };
}

const step = (name: string) => screen.findByRole("heading", { level: 3, name });
const current = () => document.querySelector('[aria-current="step"]');

describe("the first-run guide", () => {
  it("starts at the partner on an empty installation, and moves on once it is created", async () => {
    const api = fakeApi();
    const { user } = await open(api);
    await step("A partner");
    expect(within(current() as HTMLElement).getByRole("heading", { level: 3 }).textContent).toBe(
      "A partner",
    );
    // The five steps are an ordered list, the later ones saying they wait.
    expect(document.querySelectorAll("section ol > li").length).toBe(5);
    expect(screen.getAllByText("After the previous step.").length).toBe(4);

    await user.type(screen.getByLabelText("Name"), "Retailer");
    const test = screen.getByRole("group", { name: "Identifier in test" });
    await user.type(within(test).getByLabelText("Value"), "9520000000011");
    await user.click(screen.getByLabelText("Also create the partner in production"));
    const production = screen.getByRole("group", { name: "Identifier in production" });
    await user.type(within(production).getByLabelText("Value"), "9520000000028");
    await user.click(screen.getByRole("button", { name: "Create the partner" }));

    expect(
      (await screen.findAllByText("The partner Retailer was created in test and in production."))
        .length,
    ).toBe(1);
    expect(
      api.config.partners.map(({ environment, name, identifiers }) => ({
        environment,
        name,
        identifiers,
      })),
    ).toEqual([
      // Production first: a refusal there comes while the form is still open to try again.
      {
        environment: "production",
        name: "Retailer",
        identifiers: [{ scheme: "gln", qualifier: "14", value: "9520000000028" }],
      },
      {
        environment: "test",
        name: "Retailer",
        identifiers: [{ scheme: "gln", qualifier: "14", value: "9520000000011" }],
      },
    ]);
    const next = await step("An endpoint");
    await waitFor(() => expect(current()?.contains(next)).toBe(true));
    expect(document.activeElement).toBe(next);
    expect(screen.getByRole("link", { name: "Add an endpoint" }).getAttribute("href")).toBe(
      "/endpoints",
    );
  });

  it("creates the partner in test only when production is not asked, or not allowed", async () => {
    const api = fakeApi();
    const { user } = await open(api, "admin", ["test"]);
    await step("A partner");
    expect(screen.queryByLabelText("Also create the partner in production")).toBeNull();
    await user.type(screen.getByLabelText("Name"), "Retailer");
    await user.type(screen.getByLabelText("Value"), "9520000000011");
    await user.click(screen.getByRole("button", { name: "Create the partner" }));
    await screen.findByText("The partner Retailer was created in test.");
    expect(api.config.partners.map((p) => p.environment)).toEqual(["test"]);
    expect(api.calls.some((call) => call.includes("/environments/production/"))).toBe(false);
  });

  it("refuses a malformed GLN before calling the api", async () => {
    const api = fakeApi();
    const { user } = await open(api);
    await step("A partner");
    await user.type(screen.getByLabelText("Name"), "Retailer");
    await user.type(screen.getByLabelText("Value"), "123");
    await user.click(screen.getByRole("button", { name: "Create the partner" }));
    expect((await screen.findByRole("alert")).textContent).toContain("13");
    expect(api.config.partners).toEqual([]);
  });

  it("creates the flow from the orders example, then reuses its mapping and version", async () => {
    const api = fakeApi();
    seedPartner(api);
    seedEndpoint(api);
    const { user, view } = await open(api);
    await step("A flow from an example");
    expect(current()?.textContent).toContain("A flow from an example");
    await user.click(screen.getByRole("button", { name: "Create the flow" }));
    await screen.findByText("The flow Distributor orders to the ERP was created in test.");

    const example = EXAMPLES[0];
    const { name, document: mapping } = readMapping(example?.mappings[0]?.text ?? "");
    expect(api.config.mappingPosts).toEqual([
      { path: "/mappings", body: { name } },
      { path: "/mappings/100/versions", body: { document: mapping } },
    ]);
    expect(api.config.flows).toHaveLength(1);
    // What the worker needs to run it (contracts/flow, "In the database"): the directory as it
    // matches UNH, the ERP's endpoint as the destination, and the ERP format in the settings.
    expect(api.config.flows[0]).toMatchObject({
      environment: "test",
      partnerId: "1",
      name: "Distributor orders to the ERP",
      direction: "inbound",
      messageType: "ORDERS",
      messageVersion: "D.96A",
      sourceEndpointId: "2",
      destinationEndpointId: "3",
      settings: { format: { format: "csv", name: "ERP orders, header and lines in one file" } },
      mappings: [{ mappingId: "100", version: 1 }],
    });
    const next = await step("A test message");
    await waitFor(() => expect(document.activeElement).toBe(next));

    // Again, from a flow that is gone: the mapping and its version are found, not made twice.
    view.unmount();
    api.config.flows.length = 0;
    const second = await open(api, "admin", ["test", "production"], true);
    await step("A flow from an example");
    await second.user.click(screen.getByRole("button", { name: "Create the flow" }));
    await waitFor(() => expect(api.config.flows).toHaveLength(1));
    expect(api.config.mappingPosts).toHaveLength(2);
    expect(api.config.mappings).toHaveLength(1);
    expect(api.config.flows[0]?.mappings).toEqual([{ mappingId: "100", version: 1 }]);
  });

  it("adds a version when the mapping of the same name differs, and builds the outbound example", async () => {
    const api = fakeApi();
    seedPartner(api);
    seedEndpoint(api);
    api.config.mappings.push({
      id: "7",
      name: readMapping(EXAMPLES[1]?.mappings[0]?.text ?? "").name,
      latestVersion: 1,
      createdAt: stamp.createdAt,
    });
    api.config.versions.set("7@1", { name: "an older text" });
    const { user } = await open(api);
    await step("A flow from an example");
    await user.selectOptions(screen.getByLabelText("Example"), "csv-to-desadv");
    // A file of the ERP finds its flow by the endpoint it came through: the source is required.
    const erp = screen.getByLabelText("Endpoint of the ERP the files come from");
    expect(erp.hasAttribute("required")).toBe(true);
    expect(within(erp).queryByRole("option", { name: "None" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Create the flow" }));
    await screen.findByText("The flow ERP despatches to the distributor was created in test.");
    const posts = api.config.mappingPosts.map((post) => post.path);
    // The old despatch mapping gets a version 2; the DESADV mapping is new, with its version 1.
    expect(posts).toEqual(["/mappings/7/versions", "/mappings", "/mappings/100/versions"]);
    expect(api.config.flows[0]).toMatchObject({
      direction: "outbound",
      messageType: "DESADV",
      messageVersion: "D.96A",
      associationCode: "EAN007",
      // Outbound: from the ERP's endpoint, delivered to the partner's, with the envelope.
      sourceEndpointId: "3",
      destinationEndpointId: "2",
      settings: {
        format: { format: "csv", name: "ERP despatches" },
        envelope: { sender: { id: "9520000000035", qualifier: "14" }, lineBreak: "lf" },
      },
      mappings: [
        { mappingId: "7", version: 2 },
        { mappingId: "100", version: 1 },
      ],
    });
  });

  it("sends the exact bytes of the example file, with the partner and a key, then links to the message", async () => {
    const api = fakeApi();
    seedPartner(api);
    seedEndpoint(api);
    seedFlow(api);
    const { user } = await open(api);
    await step("A test message");
    expect(screen.getByText("For the partner Retailer.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Send the example file po-0100.edi" }));
    await screen.findByText("The file po-0100.edi was sent.");

    expect(api.config.intakes).toHaveLength(1);
    const intake = api.config.intakes[0];
    expect(intake?.environment).toBe("test");
    expect(intake?.partnerId).toBe("1");
    expect(intake?.fileName).toBe("po-0100.edi");
    expect(intake?.key).toMatch(/^first-run-[A-Za-z0-9-]+$/);
    expect(Buffer.from(intake?.bytes ?? [])).toEqual(
      original("orders-to-csv", "fixtures", "po-0100.edi"),
    );
    const link = await screen.findByRole("link", { name: "Open the message" });
    expect(link.getAttribute("href")).toMatch(/^\/messages\/01900000-0000-7000-8000-/);
    // Received is not done: the step waits for a message that got through.
    const heading = await step("A test message");
    expect(heading.closest("li")?.textContent).not.toContain("Done");
  });

  it("sends the example as the partner of this installation: its identifier is the sender (#666)", async () => {
    const api = fakeApi();
    seedPartner(api);
    Object.assign(api.config.partners[0] as object, {
      identifiers: [
        { scheme: "siret", qualifier: "5", value: "00000000000000" },
        { scheme: "gln", qualifier: "14", value: "9520000000042" },
      ],
    });
    seedEndpoint(api);
    seedFlow(api);
    const { user } = await open(api);
    await step("A test message");
    const send = () =>
      user.click(screen.getByRole("button", { name: "Send the example file po-0100.edi" }));
    await send();
    await screen.findByText("The file po-0100.edi was sent.");
    const text = new TextDecoder().decode(api.config.intakes[0]?.bytes);
    expect(text).toContain("\nUNB+UNOA:3+9520000000042:14+9520000000035:14+");
    const first = api.messages[0]?.id;

    // The same file again is a duplicate, which nothing processes: the page leads to the first.
    Object.assign(api.messages[0] as object, { state: "failed" });
    await send();
    await screen.findByText(/^The file po-0100.edi was received before/);
    expect(api.messages.map((message) => message.state)).toEqual(["failed", "duplicate"]);
    expect(screen.getByRole("link", { name: "Open the message" }).getAttribute("href")).toBe(
      `/messages/${first}`,
    );
    const why = await screen.findByRole("link", { name: "See why" });
    expect(why.getAttribute("href")).toBe(`/messages/${first}`);
  });

  it("asks for an identifier before the example can be sent: the file would be refused", async () => {
    const api = fakeApi();
    seedPartner(api);
    Object.assign(api.config.partners[0] as object, { identifiers: [] });
    seedEndpoint(api);
    seedFlow(api);
    await open(api);
    const heading = await step("A test message");
    const item = within(heading.closest("li") as HTMLElement);
    expect(item.getByText(/^The partner Retailer has no identifier/)).toBeTruthy();
    expect(item.getByRole("link", { name: "See the partners" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Send the example file/ })).toBeNull();
  });

  it("says when the last test message failed, and counts only one that got through", async () => {
    const api = fakeApi();
    seedPartner(api);
    seedEndpoint(api);
    seedFlow(api);
    const failed = api.addMessage({ partnerId: "1", state: "failed" });
    await open(api);
    const heading = await step("A test message");
    expect(current()?.contains(heading)).toBe(true);
    expect(
      within(heading.closest("li") as HTMLElement).getByText("The last test message failed."),
    ).toBeTruthy();
    expect(screen.getByRole("link", { name: "See why" }).getAttribute("href")).toBe(
      `/messages/${failed}`,
    );
  });

  it("waits for an endpoint of the ERP too, where an inbound flow delivers", async () => {
    const api = fakeApi();
    seedPartner(api);
    seedEndpoint(api, false);
    await open(api);
    // The partner's endpoint alone does not do: the worker needs a destination.
    const endpoints = await step("An endpoint");
    expect(current()?.contains(endpoints)).toBe(true);
    expect(
      within(endpoints.closest("li") as HTMLElement).getByText(
        /^An endpoint of the ERP, with no partner/,
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Create the flow" })).toBeNull();
  });

  it("does not take a partner of the same name with other identifiers for the new one", async () => {
    const api = fakeApi();
    api.config.partners.push({
      id: "9",
      environment: "production",
      name: "Retailer",
      active: true,
      identifiers: [{ scheme: "gln", qualifier: "14", value: "9520000000042" }],
      ...stamp,
    });
    const { user } = await open(api);
    await step("A partner");
    await user.type(screen.getByLabelText("Name"), "Retailer");
    const test = screen.getByRole("group", { name: "Identifier in test" });
    await user.type(within(test).getByLabelText("Value"), "9520000000011");
    await user.click(screen.getByLabelText("Also create the partner in production"));
    const production = screen.getByRole("group", { name: "Identifier in production" });
    await user.type(within(production).getByLabelText("Value"), "9520000000028");
    await user.click(screen.getByRole("button", { name: "Create the partner" }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "A partner named Retailer already exists in Production with other identifiers",
    );
    // Nothing made in test: the form is still there to choose another name.
    expect(api.config.partners.map((partner) => partner.environment)).toEqual(["production"]);
  });

  it("updates the flow it made when its answer was lost, instead of making a second", async () => {
    const api = fakeApi();
    seedPartner(api);
    seedEndpoint(api);
    // The api makes the flow, but its answer is lost on the way back: the admin clicks again.
    let lost = false;
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const answer = await api.fetch(input, init);
      const url = new URL(String(input), "http://console.test");
      if (!lost && init?.method === "POST" && url.pathname === "/api/environments/test/flows") {
        lost = true;
        return new Response(null, { status: 502 });
      }
      return answer;
    }) as typeof globalThis.fetch;
    const history = createMemoryHistory({ initialEntries: ["/"] });
    render(<App baseUrl="/api" fetch={fetch} history={history} language="en" />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("API token"), api.add("someone", "admin"));
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await step("A flow from an example");
    await user.click(screen.getByRole("button", { name: "Create the flow" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Create the flow" }));
    await screen.findByText("The flow Distributor orders to the ERP was created in test.");
    expect(api.config.flows).toHaveLength(1);
    expect(
      api.calls.filter((call) => call.startsWith("PATCH /api/environments/test/flows/")),
    ).toHaveLength(1);
  });

  it("sends no example file to a flow that was not made from an example, and says why", async () => {
    const api = fakeApi();
    seedPartner(api);
    seedEndpoint(api);
    seedFlow(api);
    const custom = api.config.flows[0];
    if (custom !== undefined) custom.name = "Invoices of a bakery";
    await open(api);
    await step("A test message");
    expect(await screen.findByText(/^This flow was not made from an example here/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Send the example file/ })).toBeNull();
    expect(api.config.intakes).toEqual([]);
  });

  it("has the ERP's file of an outbound example put in the flow's source, never sent as the partner's", async () => {
    const api = fakeApi();
    seedPartner(api);
    seedEndpoint(api);
    seedOutboundFlow(api);
    await open(api);
    const heading = await step("A test message");
    const item = within(heading.closest("li") as HTMLElement);
    expect(item.getByText("Put des-0001.csv where the endpoint erp orders reads it.")).toBeTruthy();
    const download = item.getByRole("link", { name: "Download des-0001.csv" });
    expect(download.getAttribute("download")).toBe("des-0001.csv");
    const href = download.getAttribute("href") ?? "";
    expect(href.startsWith("data:text/csv;charset=utf-8,")).toBe(true);
    expect(Buffer.from(decodeURIComponent(href.slice(href.indexOf(",") + 1)))).toEqual(
      original("csv-to-desadv", "fixtures", "des-0001.csv"),
    );
    // The intake records a file as the partner's, inbound: no flow would take the ERP's there.
    expect(item.queryByRole("button", { name: /^Send the example file/ })).toBeNull();
    expect(api.config.intakes).toEqual([]);
  });

  it("says when the outbound flow has no endpoint of the ERP to take its file from", async () => {
    const api = fakeApi();
    seedPartner(api);
    seedEndpoint(api);
    seedOutboundFlow(api, null);
    await open(api);
    const heading = await step("A test message");
    const item = within(heading.closest("li") as HTMLElement);
    expect(item.getByText(/^The flow has no endpoint of the ERP as its source/)).toBeTruthy();
    expect(item.getByRole("link", { name: "See the flows" }).getAttribute("href")).toBe("/flows");
    expect(api.config.intakes).toEqual([]);
  });

  it("links the promotion to the flow of the guide", async () => {
    const api = fakeApi();
    seedPartner(api);
    seedEndpoint(api);
    seedFlow(api);
    api.addMessage({ partnerId: "1", state: "delivered" });
    const { user } = await open(api);
    const heading = await step("Promotion to production");
    await waitFor(() => expect(current()?.contains(heading)).toBe(true));
    const link = screen.getByRole("link", { name: "Review and promote" });
    expect(link.getAttribute("href")).toBe("/flows/30/promotion");
    await user.click(link);
    expect(await screen.findByRole("button", { name: "Promote to production" })).toBeTruthy();
  });

  it("says when every step is done, and when production is not for this token", async () => {
    const api = fakeApi();
    seedPartner(api);
    seedEndpoint(api);
    seedFlow(api);
    api.addMessage({ partnerId: "1", state: "delivered" });
    await open(api, "admin", ["test"]);
    await step("Promotion to production");
    expect(
      screen.getByText(
        "Production is for an administrator of production: this token has no access to it.",
      ),
    ).toBeTruthy();
    expect(await screen.findByText("Every step is done. You can hide this guide.")).toBeTruthy();
    // The steps are folded: what waits for a person is not under five of them.
    expect(screen.getByText("The five steps").closest("details")?.open).toBe(false);
    const order = screen.getByRole("heading", { name: "What waits for a person" });
    const guide = screen.getByRole("heading", { name: "Get started" });
    expect(order.compareDocumentPosition(guide)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(document.querySelector('[aria-current="step"]')).toBeNull();
  });

  it("is hidden for good on this browser, and comes back when asked", async () => {
    const api = fakeApi();
    const first = await open(api);
    await step("A partner");
    await first.user.click(screen.getByRole("button", { name: "Hide this guide" }));
    expect(localStorage.getItem("libredi.firstRun.hidden")).toBe("1");
    const show = screen.getByRole("button", { name: "Show the getting-started guide" });
    expect(document.activeElement).toBe(show);
    expect(screen.queryByRole("heading", { level: 2, name: "Get started" })).toBeNull();
    // The rest of the dashboard is still there.
    expect(screen.getByRole("heading", { level: 2, name: "Service status" })).toBeTruthy();

    // A new visit with the same storage.
    first.view.unmount();
    const history = createMemoryHistory({ initialEntries: ["/"] });
    render(<App baseUrl="/api" fetch={api.fetch} history={history} language="en" />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    const again = await screen.findByRole("button", { name: "Show the getting-started guide" });
    expect(screen.queryByRole("heading", { level: 3, name: "A partner" })).toBeNull();
    await userEvent.setup().click(again);
    expect(await step("A partner")).toBeTruthy();
    expect(localStorage.getItem("libredi.firstRun.hidden")).toBeNull();
    expect(document.activeElement).toBe(
      screen.getByRole("heading", { level: 2, name: "Get started" }),
    );
  });

  it.each(["operator", "viewer"] as const)("is not shown to a %s", async (role) => {
    const api = fakeApi();
    await open(api, role);
    await screen.findByText("The API is ready.");
    expect(screen.queryByRole("heading", { level: 2, name: "Get started" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Show the getting-started guide" })).toBeNull();
    // The dashboard's counts read the partners for everyone (#120): the guide's own requests are
    // those of the endpoints and the flows.
    expect(api.calls.some((call) => /\/(endpoints|flows)\b/.test(call))).toBe(false);
  });
});
