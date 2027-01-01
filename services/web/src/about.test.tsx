import { createMemoryHistory } from "@tanstack/react-router";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { App } from "./App.tsx";
import { LIBREDI_SOURCE, SFTPGO_SOURCE } from "./licences.ts";
import { fakeApi } from "./test-api.ts";

const SFTPGO_LINK = "Source code of SFTPGo v2.8.0";

describe("the licences (SFTPGo's additional terms, Libredi's AGPL)", () => {
  it("show SFTPGo's attribution and both sources on the sign-in page, before any token", () => {
    const api = fakeApi();
    render(<App baseUrl="/api" fetch={api.fetch} language="en" />);
    const footer = screen.getByRole("contentinfo");
    expect(footer.textContent).toContain("served by SFTPGo, by Nicola Murino and contributors");
    expect(footer.textContent).toContain("not affiliated with or endorsed by the SFTPGo project");
    expect(within(footer).getByRole("link", { name: SFTPGO_LINK }).getAttribute("href")).toBe(
      SFTPGO_SOURCE,
    );
    expect(
      within(footer).getByRole("link", { name: "Source code of Libredi" }).getAttribute("href"),
    ).toBe(LIBREDI_SOURCE);
  });

  it("are on every page of the console, with a link to About and licences", async () => {
    const api = fakeApi();
    const history = createMemoryHistory({ initialEntries: ["/messages"] });
    render(<App baseUrl="/api" fetch={api.fetch} history={history} language="en" />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("API token"), api.add("reader", "viewer"));
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    const footer = await screen.findByRole("contentinfo");
    expect(within(footer).getByRole("link", { name: SFTPGO_LINK })).toBeTruthy();
    await user.click(within(footer).getByRole("link", { name: "About and licences" }));
    expect(
      await screen.findByRole("heading", { level: 1, name: "About and licences" }),
    ).toBeTruthy();
    expect(screen.getByRole("link", { name: "SFTPGo's additional terms" })).toBeTruthy();
    // The file that the build writes next to the page (third-party-licences.ts).
    expect(
      screen.getByRole("link", { name: "Their notices and licences" }).getAttribute("href"),
    ).toBe("/THIRD_PARTY_LICENSES.txt");
    expect(screen.getByRole("link", { name: "Libredi's licence (GNU AGPL v3.0)" })).toBeTruthy();
  });
});
