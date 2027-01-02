import { createMemoryHistory } from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import axe from "axe-core";
import { describe, expect, it } from "vitest";
import { App } from "./App.tsx";
import { fakeApi } from "./test-api.ts";

// Why a message failed, in the list (#120), and the dashboard's counts per partner and state.

const audit = async () =>
  (
    await axe.run(document.documentElement, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"] },
      rules: { "color-contrast": { enabled: false } },
    })
  ).violations.map((violation) => violation.id);

async function open(
  path: string,
  seed: (api: ReturnType<typeof fakeApi>) => void,
  language: "en" | "fr" = "en",
) {
  const api = fakeApi();
  const stamp = { createdAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-01T10:00:00.000Z" };
  api.config.partners.push(
    { id: "1", environment: "test", name: "Retailer", active: true, identifiers: [], ...stamp },
    { id: "2", environment: "test", name: "Bakery", active: true, identifiers: [], ...stamp },
  );
  seed(api);
  const history = createMemoryHistory({ initialEntries: [path] });
  render(<App baseUrl="/api" fetch={api.fetch} history={history} language={language} />);
  const user = userEvent.setup();
  await user.type(
    screen.getByLabelText(language === "en" ? "API token" : "Jeton d’API"),
    api.add("reader", "viewer"),
  );
  await user.click(
    screen.getByRole("button", { name: language === "en" ? "Sign in" : "Se connecter" }),
  );
  return { api, user };
}

describe("why a message failed, in the list", () => {
  it("says it in a few words of the console's language, or in the worker's words", async () => {
    await open("/messages", (api) => {
      api.addMessage({
        fileName: "stopped.edi",
        state: "failed",
        error: { code: "PROCESSING_STOPPED", message: "Processing stopped while mapping." },
      });
      api.addMessage({
        fileName: "odd.edi",
        state: "failed",
        error: { code: "SOMETHING_NEW", message: "Something new went wrong." },
      });
      api.addMessage({ fileName: "fine.edi", state: "delivered" });
    });
    const stopped = (await screen.findByRole("link", { name: "stopped.edi" })).closest("tr");
    expect(
      within(stopped as HTMLElement).getByText(
        "Processing stopped: the worker gave up after its retries",
      ),
    ).toBeTruthy();
    const odd = screen.getByRole("link", { name: "odd.edi" }).closest("tr") as HTMLElement;
    const sentence = within(odd).getByText("Something new went wrong.");
    // The worker's sentence is English, whatever the language of the console.
    expect(sentence.getAttribute("lang")).toBe("en");
    const fine = screen.getByRole("link", { name: "fine.edi" }).closest("tr") as HTMLElement;
    expect(fine.querySelector(".why")).toBeNull();
    expect(await audit()).toEqual([]);
  });

  it("speaks French", async () => {
    await open(
      "/messages",
      (api) => {
        api.addMessage({
          fileName: "stopped.edi",
          state: "failed",
          error: { code: "ERP_FILE_NOT_WRITTEN", message: "The ERP file cannot be written." },
        });
      },
      "fr",
    );
    expect(
      await screen.findByText("Le fichier de l’ERP ne peut pas être écrit à partir de ce message"),
    ).toBeTruthy();
  });
});

describe("the dashboard's counts", () => {
  it("counts the messages of the last 7 days per partner and state, failures marked", async () => {
    await open("/", (api) => {
      api.addMessage({ partnerId: "1", state: "delivered" });
      api.addMessage({ partnerId: "1", state: "delivered" });
      api.addMessage({ partnerId: "1", state: "failed" });
      api.addMessage({ partnerId: "2", state: "delivered" });
      api.addMessage({ partnerId: null, state: "received" });
      api.addMessage({ partnerId: "1", state: "failed", environment: "production" });
    });
    const table = await screen.findByRole("table", {
      name: "Messages received in the last 7 days, per partner and state",
    });
    const rows = within(table)
      .getAllByRole("row")
      .map((row) => [...row.querySelectorAll("th, td")].map((cell) => cell.textContent));
    // Only the states that have messages; partners by name, the ERP's messages last.
    expect(rows).toEqual([
      ["Partner", "Received", "Delivered", "Failed", "Total"],
      ["Bakery", "0", "1", "0", "1"],
      ["Retailer", "0", "2", "1", "3"],
      ["No partner (from the ERP)", "1", "0", "0", "1"],
    ]);
    const failed = within(table)
      .getAllByRole("cell")
      .filter((cell) => cell.className.includes("failed"));
    expect(failed.map((cell) => cell.textContent)).toEqual(["1"]);
    expect(await audit()).toEqual([]);
  });

  it("shows another environment on demand, and says when there is nothing", async () => {
    const { user } = await open("/", (api) => {
      api.addMessage({ partnerId: "1", state: "failed", environment: "production" });
    });
    expect(await screen.findByText("No message received in the last 7 days.")).toBeTruthy();
    await user.selectOptions(screen.getByLabelText("Environment"), "production");
    expect(await screen.findByRole("table")).toBeTruthy();
  });
});

describe("the partner of a message (#592)", () => {
  const name = (row: HTMLElement | null) => within(row as HTMLElement).getByText("Bakery");

  it("is shown by its name, in the list and in the detail", async () => {
    const { user } = await open("/messages", (api) => {
      api.addMessage({ fileName: "bread.edi", partnerId: "2" });
      api.addMessage({ fileName: "gone.edi", partnerId: "99" });
    });
    const link = await screen.findByRole("link", { name: "bread.edi" });
    await screen.findByRole("option", { name: "Bakery" });
    expect(name(link.closest("tr"))).toBeTruthy();
    // A partner that cannot be found keeps its id.
    const gone = screen.getByRole("link", { name: "gone.edi" }).closest("tr") as HTMLElement;
    expect(within(gone).getByText("99")).toBeTruthy();
    await user.click(link);
    await screen.findByRole("heading", { level: 1, name: "bread.edi" });
    expect((await screen.findByText("Bakery")).tagName).toBe("DD");
  });

  it("is chosen by its name in the filters, among those of the environment chosen", async () => {
    const { api, user } = await open("/messages", (api) => {
      api.config.partners.push({
        id: "3",
        environment: "production",
        name: "Retailer in production",
        active: true,
        identifiers: [],
        createdAt: "2026-11-01T10:00:00.000Z",
        updatedAt: "2026-11-01T10:00:00.000Z",
      });
      api.addMessage({ fileName: "bread.edi", partnerId: "2" });
      api.addMessage({ fileName: "orders.edi", partnerId: "1" });
    });
    await screen.findByRole("option", { name: "Bakery" });
    const partner = screen.getByLabelText("Partner") as HTMLSelectElement;
    await user.selectOptions(partner, "Bakery");
    await user.click(screen.getByRole("button", { name: "Show" }));
    await waitFor(() => expect(screen.queryByRole("link", { name: "orders.edi" })).toBeNull());
    expect(screen.getByRole("link", { name: "bread.edi" })).toBeTruthy();

    // Another environment has other partners: the one chosen does not follow.
    await user.selectOptions(screen.getByLabelText("Environment"), "production");
    await screen.findByRole("option", { name: "Retailer in production" });
    expect([...partner.options].map((option) => option.label)).toEqual([
      "Any partner",
      "Retailer in production",
    ]);
    expect(partner.value).toBe("");
    await user.click(screen.getByRole("button", { name: "Show" }));
    await screen.findByText("No message matches these filters.");
    expect(api.calls.filter((call) => call.startsWith("GET /api/messages?")).at(-1)).toBe(
      "GET /api/messages?environment=production&limit=50",
    );
  });
});
