import { createMemoryHistory } from "@tanstack/react-router";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import axe from "axe-core";
import { describe, expect, it } from "vitest";
import { App } from "./App.tsx";
import { fakeApi } from "./test-api.ts";

function setup(
  fields: Parameters<ReturnType<typeof fakeApi>["addMessage"]>[0],
  role: "viewer" | "operator" | "admin" = "operator",
) {
  const api = fakeApi();
  api.config.mappings.push({
    id: "7",
    name: "orders in",
    latestVersion: 2,
    createdAt: "2026-11-01T10:00:00.000Z",
  });
  const id = api.addMessage({ fileName: "orders.edi", ...fields }, "UNB+UNOC:3+A+B'UNZ+0+1'");
  const history = createMemoryHistory({ initialEntries: [`/messages/${id}`] });
  render(<App baseUrl="/api" fetch={api.fetch} history={history} language="en" />);
  const user = userEvent.setup();
  return { api, id, user, token: api.add("someone", role) };
}

async function signIn(user: ReturnType<typeof userEvent.setup>, token: string) {
  await user.type(screen.getByLabelText("API token"), token);
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  await screen.findByRole("heading", { level: 1, name: "orders.edi" });
}

describe("replaying a message from its page", () => {
  it("replays it with the version chosen, once, and links the new message to it", async () => {
    const { api, id, user, token } = setup({ state: "failed" });
    await signIn(user, token);
    const panel = await screen.findByRole("region", { name: "Replay" });
    expect(panel).toBeTruthy();
    await user.click(await screen.findByLabelText("A version I choose"));
    await user.selectOptions(await screen.findByLabelText("Mapping"), "7");
    expect((screen.getByLabelText("Mapping version") as HTMLInputElement).value).toBe("2");
    await user.clear(screen.getByLabelText("Mapping version"));
    await user.type(screen.getByLabelText("Mapping version"), "1");
    await user.type(screen.getByLabelText("Why (optional)"), "mapping fixed");
    await user.click(screen.getByRole("button", { name: "Replay in test" }));

    const status = await screen.findByText("Replayed as a new message:");
    expect(api.replays).toEqual([
      {
        id,
        key: expect.stringMatching(/^replay-/),
        body: { mappings: [{ mappingId: "7", version: 1 }], reason: "mapping fixed" },
      },
    ]);
    const results = await axe.run(document.documentElement, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"] },
      rules: { "color-contrast": { enabled: false } },
    });
    expect(results.violations.map((violation) => violation.id)).toEqual([]);

    // The new message says what it replays.
    await user.click(status.parentElement?.querySelector("a") as HTMLAnchorElement);
    expect(await screen.findByText("Replay of")).toBeTruthy();
    expect(screen.getByRole("link", { name: id })).toBeTruthy();
  });

  it("sends a stopped message back with the versions of its flow, by default", async () => {
    const { api, id, user, token } = setup({ state: "failed" });
    await signIn(user, token);
    expect(
      ((await screen.findByLabelText("Those its flow runs now")) as HTMLInputElement).checked,
    ).toBe(true);
    expect(screen.queryByLabelText("Mapping")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Replay in test" }));
    await screen.findByText("Replayed as a new message:");
    expect(api.replays).toEqual([{ id, key: expect.stringMatching(/^replay-/), body: {} }]);
  });

  it("asks to confirm a new delivery when the message was delivered", async () => {
    const { api, id, user, token } = setup({ state: "delivered" });
    await signIn(user, token);
    await user.click(await screen.findByLabelText("A version I choose"));
    await user.selectOptions(await screen.findByLabelText("Mapping"), "7");
    const submit = screen.getByRole("button", { name: "Replay in test" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    await user.click(
      screen.getByLabelText(
        "This message was delivered: its file will be delivered again. I confirm the replay.",
      ),
    );
    expect(submit.disabled).toBe(false);
    await user.click(submit);
    await screen.findByText("Replayed as a new message:");
    expect(api.replays.map((replay) => replay.id)).toEqual([id]);
  });

  const AGAIN = /Its file was delivered, whole or in part, or is on its way/;

  it("asks to confirm when a replay of the failed message went through", async () => {
    const { api, user, token } = setup({
      state: "failed",
      replay: { id: "01900000-0000-7000-8000-000000000099", state: "delivered" },
    });
    await signIn(user, token);
    const submit = (await screen.findByRole("button", {
      name: "Replay in test",
    })) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    await user.click(screen.getByLabelText(AGAIN));
    await user.click(submit);
    await screen.findByText("Replayed as a new message:");
    expect(api.replays[0]?.body).toEqual({ deliverAgain: true });
  });

  it("asks to confirm once the api says that the file was delivered by another message", async () => {
    const { api, id, user, token } = setup({ state: "failed" });
    api.config.delivered.add(id);
    await signIn(user, token);
    const submit = await screen.findByRole("button", { name: "Replay in test" });
    expect(screen.queryByLabelText(AGAIN)).toBeNull();
    await user.click(submit);
    await user.click(await screen.findByLabelText(AGAIN));
    expect(screen.getByText("The message could not be replayed.")).toBeTruthy();
    expect(api.replays).toEqual([]);
    await user.click(submit);
    await screen.findByText("Replayed as a new message:");
    expect(api.replays).toMatchObject([{ id, body: { deliverAgain: true } }]);
  });

  it("asks which flow when several could handle a message that had none (#680)", async () => {
    const { api, id, user, token } = setup({ state: "failed", partnerId: "1", endpointId: "3" });
    api.config.ambiguous.add(id);
    const stamp = { createdAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-01T10:00:00.000Z" };
    for (const [flowId, name, fields] of [
      ["10", "Orders", { sourceEndpointId: "3" }],
      ["11", "Invoices", { sourceEndpointId: "3" }],
      ["12", "Off", { enabled: false }],
      ["13", "Of another partner", { partnerId: "2" }],
      ["14", "Of another endpoint", { sourceEndpointId: "9" }],
    ] as const) {
      api.config.flows.push({
        id: flowId,
        environment: "test",
        partnerId: "1",
        name,
        direction: "inbound",
        syntax: "edifact",
        messageType: "ORDERS",
        messageVersion: "D96A",
        associationCode: "",
        sourceEndpointId: null,
        destinationEndpointId: null,
        validation: "strict",
        acknowledgement: "none",
        settings: {},
        enabled: true,
        mappings: [],
        ...stamp,
        ...fields,
      });
    }
    await signIn(user, token);
    const submit = (await screen.findByRole("button", {
      name: "Replay in test",
    })) as HTMLButtonElement;
    await user.click(submit);
    const which = (await screen.findByLabelText(
      "Several flows could handle this message. Which one?",
    )) as HTMLSelectElement;
    await screen.findByRole("option", { name: "Invoices" });
    expect([...which.options].map((option) => option.text)).toEqual([
      "Choose a flow",
      "Orders",
      "Invoices",
    ]);
    expect(submit.disabled).toBe(true);
    await user.selectOptions(which, "11");
    await user.click(submit);
    await screen.findByText("Replayed as a new message:");
    expect(api.replays).toMatchObject([{ id, body: { flowId: "11" } }]);
  });

  it("replays a duplicate by itself, once its orders were looked at (#680)", async () => {
    const { api, user, token } = setup({ state: "duplicate" });
    await signIn(user, token);
    const submit = (await screen.findByRole("button", {
      name: "Replay in test",
    })) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    await user.click(screen.getByLabelText(/I looked at its orders: they are new/));
    await user.click(submit);
    await screen.findByText("Replayed as a new message:");
    expect(api.replays[0]?.body).toEqual({ newOrders: true });
  });

  it("is not offered on a message still in progress", async () => {
    const received = setup({ state: "received" });
    await signIn(received.user, received.token);
    expect(screen.queryByRole("region", { name: "Replay" })).toBeNull();
  });

  it("is not offered in production to an operator", async () => {
    const operator = setup({ state: "failed", environment: "production" });
    await signIn(operator.user, operator.token);
    expect(screen.queryByRole("region", { name: "Replay" })).toBeNull();
  });

  it("lets an admin of production replay there", async () => {
    const { user, token } = setup({ state: "failed", environment: "production" }, "admin");
    await signIn(user, token);
    expect(await screen.findByText(/with a promoted mapping version only/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Replay in production" })).toBeTruthy();
  });

  it("is not offered to a viewer", async () => {
    const viewer = setup({ state: "failed" }, "viewer");
    await signIn(viewer.user, viewer.token);
    expect(screen.queryByRole("region", { name: "Replay" })).toBeNull();
  });
});
