import type { Components } from "@libredi/contracts/api";
import { createMemoryHistory } from "@tanstack/react-router";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import axe from "axe-core";
import { describe, expect, it } from "vitest";
import { App } from "./App.tsx";
import { fakeApi } from "./test-api.ts";

type AuditEntry = Components["schemas"]["AuditEntry"];

// The audit log of tonight's actions: who did it, by name, and the message an entry is about.

const entry = (
  fields: Pick<AuditEntry, "tokenId" | "tokenName" | "action"> & Partial<AuditEntry>,
): AuditEntry => ({
  id: String(Math.random()).slice(2),
  at: "2026-11-02T10:00:00.000Z",
  role: "operator" as const,
  via: "console" as const,
  environment: "test",
  targetType: "message",
  targetId: "01900000-0000-7000-8000-000000000001",
  outcome: "success" as const,
  details: {},
  ...fields,
});

async function open() {
  const api = fakeApi();
  const admin = api.add("night admin", "admin");
  api.add("ops laptop", "operator");
  api.addMessage({ fileName: "orders.edi", state: "failed" });
  const [adminToken, opsToken] = [
    ...(
      await (
        await api.fetch("/api/tokens", {
          headers: { authorization: `Bearer ${admin}` },
        })
      ).json()
    ).items,
  ] as { id: string; name: string }[];
  api.config.audit.push(
    entry({
      tokenId: adminToken?.id ?? "",
      tokenName: "night admin",
      role: "admin",
      action: "token.create",
      targetType: "token",
      targetId: "0000000000000099",
    }),
    entry({ tokenId: opsToken?.id ?? "", tokenName: "ops laptop", action: "message.replay" }),
  );
  const history = createMemoryHistory({ initialEntries: ["/audit"] });
  render(<App baseUrl="/api" fetch={api.fetch} history={history} language="en" />);
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("API token"), admin);
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  await screen.findByRole("heading", { level: 1, name: "Audit log" });
  return { api, user, opsToken };
}

describe("the audit log", () => {
  it("filters by who acted, chosen by name", async () => {
    const { api, user, opsToken } = await open();
    const who = await screen.findByLabelText("Who");
    await screen.findByRole("option", { name: "ops laptop (Operator)" });
    await user.selectOptions(who, opsToken?.id ?? "");
    await user.click(screen.getByRole("button", { name: "Show" }));
    expect(await screen.findByText("Entries shown: 1.")).toBeTruthy();
    expect(api.calls.at(-1)).toBe(`GET /api/audit?limit=50&tokenId=${opsToken?.id}`);
  });

  it("links an entry about a message to its page", async () => {
    const { user } = await open();
    const table = await screen.findByRole("table");
    const link = within(table).getByRole("link", { name: "01900000-0000-7000-8000-000000000001" });
    // An entry about a token is not a link.
    expect(within(table).queryByRole("link", { name: "0000000000000099" })).toBeNull();
    const results = await axe.run(document.documentElement, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"] },
      rules: { "color-contrast": { enabled: false } },
    });
    expect(results.violations.map((violation) => violation.id)).toEqual([]);
    await user.click(link);
    expect(await screen.findByRole("heading", { level: 1, name: "orders.edi" })).toBeTruthy();
  });
});
