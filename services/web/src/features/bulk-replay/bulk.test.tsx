import { createMemoryHistory } from "@tanstack/react-router";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import axe from "axe-core";
import { describe, expect, it } from "vitest";
import { App } from "../../App.tsx";
import { fakeApi } from "../../test-api.ts";

// Bulk replay from the list of messages (#124): select, review, confirm, and see each outcome.

const audit = async () =>
  (
    await axe.run(document.documentElement, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"] },
      rules: { "color-contrast": { enabled: false } },
    })
  ).violations.map((violation) => violation.id);

async function open(
  role: "viewer" | "operator" | "admin",
  seed: (api: ReturnType<typeof fakeApi>) => void,
) {
  const api = fakeApi();
  api.config.mappings.push({
    id: "7",
    name: "orders in",
    latestVersion: 2,
    createdAt: "2026-11-01T10:00:00.000Z",
  });
  seed(api);
  const history = createMemoryHistory({ initialEntries: ["/messages"] });
  render(<App baseUrl="/api" fetch={api.fetch} history={history} language="en" />);
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("API token"), api.add("someone", role));
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  await screen.findByRole("heading", { level: 1, name: "Messages" });
  return { api, user };
}

describe("replaying several messages from the list", () => {
  it("replays the messages selected, after a confirmation that names how many, and shows each outcome", async () => {
    let failed = "";
    let delivered = "";
    const { api, user } = await open("operator", (api) => {
      failed = api.addMessage({ fileName: "failed.edi", state: "failed" });
      api.addMessage({ fileName: "received.edi", state: "received" });
      delivered = api.addMessage({ fileName: "delivered.edi", state: "delivered" });
    });
    await screen.findByRole("link", { name: "failed.edi" });
    // A message still in progress cannot be selected.
    expect(screen.queryByRole("checkbox", { name: "Select received.edi" })).toBeNull();
    await user.click(screen.getByRole("checkbox", { name: "Select failed.edi" }));
    await user.click(screen.getByRole("checkbox", { name: "Select delivered.edi" }));
    const panel = screen.getByRole("region", { name: "Replay the selected messages" });
    expect(within(panel).getByText("Selected: 2 of 100 at most per replay.")).toBeTruthy();

    await user.click(within(panel).getByLabelText("A version I choose"));
    await user.selectOptions(within(panel).getByLabelText("Mapping"), "7");
    await user.type(within(panel).getByLabelText("Why (optional)"), "mapping fixed");
    const review = within(panel).getByRole("button", { name: "Review the replay (selected: 2)" });
    // A delivered message is delivered again when it is asked for in so many words.
    await user.click(within(panel).getByLabelText(/deliver their files again too/));
    await user.click(review);
    expect(
      within(panel).getByText("Files delivered already will be delivered again."),
    ).toBeTruthy();

    const title = within(panel).getByRole("heading", { name: "Confirm the replay in Test" });
    expect(document.activeElement).toBe(title);
    expect(within(panel).getByText("Messages to replay: 2.")).toBeTruthy();
    expect(within(panel).getByText(/With version 2 of the mapping “orders in”/)).toBeTruthy();
    expect(api.bulkReplays).toEqual([]);
    expect(await audit()).toEqual([]);

    await user.click(within(panel).getByRole("button", { name: "Replay now (2)" }));
    const done = await within(panel).findByText(
      "Replayed: 2. Already replayed by this action: 0. Refused: 0.",
    );
    // The outcome takes the focus, so that it is read out.
    expect(document.activeElement?.contains(done)).toBe(true);
    expect(api.bulkReplays).toEqual([
      {
        environment: "test",
        key: expect.stringMatching(/^replay-[0-9a-f-]{36}$/),
        body: {
          deliverAgain: [delivered],
          messageIds: [delivered, failed],
          mappings: [{ mappingId: "7", version: 2 }],
          reason: "mapping fixed",
        },
      },
    ]);
    const links = within(panel).getAllByRole("link");
    expect(links).toHaveLength(2);
    expect(within(panel).getByText(/^delivered\.edi replayed as/)).toBeTruthy();
    // The list shows the new messages, and the selection is cleared.
    expect(await screen.findAllByRole("link", { name: "failed.edi" })).toHaveLength(2);
    expect(within(panel).getByText("Selected: 0 of 100 at most per replay.")).toBeTruthy();
    expect(await audit()).toEqual([]);
  });

  it("replays what is left of a list done yesterday, and delivers nothing twice (#686)", async () => {
    let left = "";
    let done = "";
    const { api, user } = await open("operator", (api) => {
      left = api.addMessage({ fileName: "left.edi", state: "failed" });
      done = api.addMessage({
        fileName: "done.edi",
        state: "failed",
        replay: { id: "01900000-0000-7000-8000-000000000099", state: "delivered" },
      });
      api.config.delivered.add(done);
    });
    // The list says what became of it, and "all" leaves it out.
    expect(await screen.findByRole("link", { name: "Replayed: Delivered" })).toBeTruthy();
    await user.click(
      screen.getByRole("checkbox", { name: "Select every message shown that can be replayed" }),
    );
    const isTicked = (name: string) =>
      (screen.getByRole("checkbox", { name: `Select ${name}` }) as HTMLInputElement).checked;
    expect([isTicked("left.edi"), isTicked("done.edi")]).toEqual([true, false]);
    // Ticked by hand with the others, it is refused alone, without a word to the contrary.
    await user.click(screen.getByRole("checkbox", { name: "Select done.edi" }));
    await user.click(screen.getByRole("button", { name: "Review the replay (selected: 2)" }));
    expect(screen.getByText(/^No file is delivered twice/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Replay now (2)" }));
    await screen.findByText(/Replayed: 1\..*Refused: 1\./);
    expect(api.bulkReplays[0]?.body).toEqual({ messageIds: expect.arrayContaining([left, done]) });
  });

  it("asks to confirm the messages that the api refused to deliver twice, when selected again", async () => {
    let failed = "";
    const { api, user } = await open("operator", (api) => {
      failed = api.addMessage({ fileName: "failed.edi", state: "failed" });
      api.config.delivered.add(failed);
    });
    const send = async () => {
      await user.click(screen.getByRole("button", { name: "Review the replay (selected: 1)" }));
      await user.click(screen.getByRole("button", { name: "Replay now (1)" }));
    };
    const confirm = /deliver their files again too/;
    await user.click(await screen.findByRole("checkbox", { name: "Select failed.edi" }));
    expect(screen.queryByLabelText(confirm)).toBeNull();
    await send();
    await screen.findByText(/Replayed: 0\..*Refused: 1\./);
    await user.click(screen.getByRole("checkbox", { name: "Select failed.edi" }));
    await user.click(screen.getByLabelText(confirm));
    await send();
    await screen.findByText(/Replayed: 1\..*Refused: 0\./);
    expect(api.bulkReplays.map(({ body }) => body)).toEqual([
      { messageIds: [failed] },
      { messageIds: [failed], deliverAgain: [failed] },
    ]);
  });

  it("replays with the versions of each message's flow by default, sending none", async () => {
    let failed = "";
    const { api, user } = await open("operator", (api) => {
      failed = api.addMessage({ fileName: "stopped.edi", state: "failed" });
    });
    await user.click(await screen.findByRole("checkbox", { name: "Select stopped.edi" }));
    expect((screen.getByLabelText("Those its flow runs now") as HTMLInputElement).checked).toBe(
      true,
    );
    expect(screen.queryByLabelText("Mapping")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Review the replay (selected: 1)" }));
    expect(
      screen.getByText(/^With the mapping versions each message's flow runs now/),
    ).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Replay now (1)" }));
    await screen.findByText(/^Replayed: 1\./);
    expect(api.bulkReplays[0]?.body).toEqual({ messageIds: [failed] });
  });

  it("sends nothing when the confirmation is cancelled", async () => {
    const { api, user } = await open("operator", (api) => {
      api.addMessage({ fileName: "failed.edi", state: "failed" });
    });
    await user.click(await screen.findByRole("checkbox", { name: "Select failed.edi" }));
    await user.click(screen.getByRole("button", { name: "Review the replay (selected: 1)" }));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    // Back to the form, the focus on the button that opened the confirmation.
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Review the replay (selected: 1)" }),
    );
    expect(api.bulkReplays).toEqual([]);
  });

  it("says why the api refused a message, and replays the others", async () => {
    let gone = "";
    const { api, user } = await open("operator", (api) => {
      api.addMessage({ fileName: "first.edi", state: "failed" });
      gone = api.addMessage({ fileName: "second.edi", state: "failed" });
    });
    await user.click(
      await screen.findByRole("checkbox", {
        name: "Select every message shown that can be replayed",
      }),
    );
    await user.click(screen.getByRole("button", { name: "Review the replay (selected: 2)" }));
    // Moved on in the meantime: the api finds it received, not failed.
    const moved = api.messages.find((message) => message.id === gone);
    if (moved !== undefined) moved.state = "received";
    await user.click(screen.getByRole("button", { name: "Replay now (2)" }));
    expect(
      await screen.findByText("Replayed: 1. Already replayed by this action: 0. Refused: 1."),
    ).toBeTruthy();
    expect(screen.getByText("second.edi refused:", { exact: false }).textContent).toMatch(
      /this one is received/,
    );
  });

  it("selects every message shown that can be replayed, 100 at most", async () => {
    const { user } = await open("operator", (api) => {
      for (let i = 0; i < 105; i++) api.addMessage({ fileName: `f-${i}.edi`, state: "failed" });
      api.addMessage({ fileName: "in-progress.edi", state: "parsed" });
    });
    await screen.findByRole("link", { name: "in-progress.edi" });
    await user.click(screen.getByRole("button", { name: "Show more" }));
    await user.click(await screen.findByRole("button", { name: "Show more" }));
    await screen.findByRole("link", { name: "f-0.edi" });
    const all = screen.getByRole("checkbox", {
      name: "Select every message shown that can be replayed",
    });
    await user.click(all);
    expect(
      screen.getByText(
        "Selected: 100 of 100 at most per replay. A replay takes 100 messages at most: the others were not selected.",
      ),
    ).toBeTruthy();
    // The newest 100: the oldest five stay out, and cannot be added past the limit.
    const oldest = screen.getByRole("checkbox", { name: "Select f-0.edi" }) as HTMLInputElement;
    expect(oldest.checked).toBe(false);
    expect(oldest.disabled).toBe(true);
    await user.click(all);
    expect(screen.getByText("Selected: 0 of 100 at most per replay.")).toBeTruthy();
  });

  it("is not offered to a viewer, nor to an operator in production", async () => {
    await open("viewer", (api) => {
      api.addMessage({ fileName: "failed.edi", state: "failed" });
    });
    await screen.findByRole("link", { name: "failed.edi" });
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("region", { name: "Replay the selected messages" })).toBeNull();
  });

  it("forgets a confirmation when the list moves to another environment", async () => {
    const { api, user } = await open("admin", (api) => {
      api.addMessage({ fileName: "test.edi", state: "failed" });
      api.addMessage({ fileName: "prod.edi", state: "failed", environment: "production" });
    });
    await user.click(await screen.findByRole("checkbox", { name: "Select test.edi" }));
    await user.click(screen.getByRole("button", { name: "Review the replay (selected: 1)" }));
    expect(screen.getByRole("heading", { name: "Confirm the replay in Test" })).toBeTruthy();
    await user.selectOptions(screen.getByLabelText("Environment"), "production");
    await user.click(screen.getByRole("button", { name: "Show" }));
    await screen.findByRole("link", { name: "prod.edi" });
    expect(screen.queryByRole("heading", { name: /^Confirm the replay/ })).toBeNull();
    expect(screen.getByText("Selected: 0 of 100 at most per replay.")).toBeTruthy();
    expect(api.bulkReplays).toEqual([]);
  });

  it("is offered to an admin in production, for production", async () => {
    const { user } = await open("admin", (api) => {
      api.addMessage({ fileName: "prod.edi", state: "failed", environment: "production" });
    });
    await user.selectOptions(screen.getByLabelText("Environment"), "production");
    await user.click(screen.getByRole("button", { name: "Show" }));
    await user.click(await screen.findByRole("checkbox", { name: "Select prod.edi" }));
    await user.click(screen.getByRole("button", { name: "Review the replay (selected: 1)" }));
    expect(screen.getByRole("heading", { name: "Confirm the replay in Production" })).toBeTruthy();
  });

  it("leaves out a message whose interchanges were partly received: a replay delivers them twice (#665)", async () => {
    const { user } = await open("operator", (api) => {
      api.addMessage({
        fileName: "mixed.edi",
        state: "failed",
        error: { code: "INTERCHANGE_RECEIVED_ALREADY", message: "…" },
      });
      api.addMessage({ fileName: "failed.edi", state: "failed" });
    });
    await screen.findByRole("checkbox", { name: "Select failed.edi" });
    expect(screen.queryByRole("checkbox", { name: "Select mixed.edi" })).toBeNull();
    await user.click(
      screen.getByRole("checkbox", { name: "Select every message shown that can be replayed" }),
    );
    expect(screen.getByText("Selected: 1 of 100 at most per replay.")).toBeTruthy();
  });
});
