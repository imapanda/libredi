import { expect, type Page, test } from "@playwright/test";
import { en } from "../src/i18n/en.ts";
import { fr } from "../src/i18n/fr.ts";
import { expectNoViolation, signIn, watchErrors } from "./support.ts";

/*
 * Every page of the console in a real browser, in each language and each theme: axe with the
 * contrast of colours, no error of the page's code, and no sideways scroll of the page on a phone
 * (reflow, WCAG 1.4.10). The data is what the stack of scripts/e2e-compose.sh holds at this point.
 */

const LANGUAGES = { en, fr };
const THEMES = ["light", "dark"] as const;

type Texts = typeof en | typeof fr;
/** The pages, their heading, and the button that opens their form. */
const PAGES: readonly {
  path: string;
  heading: (t: Texts) => string;
  form?: (t: Texts) => string;
}[] = [
  { path: "/", heading: (t) => t["dashboard.title"] },
  { path: "/messages", heading: (t) => t["messages.title"] },
  { path: "/partners", heading: (t) => t["partners.title"], form: (t) => t["partners.new"] },
  { path: "/endpoints", heading: (t) => t["endpoints.title"], form: (t) => t["endpoints.new"] },
  { path: "/flows", heading: (t) => t["flows.title"], form: (t) => t["flows.new"] },
  { path: "/mappings", heading: (t) => t["nav.mappings"] },
  { path: "/alerts", heading: (t) => t["alerts.title"] },
  { path: "/samples", heading: (t) => t["samples.title"] },
  { path: "/audit", heading: (t) => t["audit.title"] },
  { path: "/usage", heading: (t) => t["usage.title"] },
  { path: "/tokens", heading: (t) => t["tokens.title"] },
  { path: "/about", heading: (t) => t["nav.about"] },
  { path: "/nowhere", heading: (t) => t["error.title"] },
];

/** Waits until nothing on the page says it is loading. */
async function settled(page: Page) {
  await expect(page.getByRole("status").filter({ hasText: "…" })).toHaveCount(0);
}

for (const language of ["en", "fr"] as const) {
  const t = LANGUAGES[language];
  for (const theme of THEMES) {
    test(`every page, in ${language}, ${theme}: axe, no error, and reflow`, async ({ page }) => {
      test.setTimeout(240_000);
      const errors = watchErrors(page);
      await signIn(page);
      await page.evaluate(
        ([chosen, colours]) => {
          localStorage.setItem("libredi.language", chosen);
          localStorage.setItem("libredi.theme", colours);
        },
        [language, theme] as const,
      );
      // The two pages whose address is an id: of a message that was delivered, and of a flow.
      await page.goto("/messages");
      const delivered = page.getByRole("row").filter({ hasText: t["state.delivered"] });
      const message = await delivered.getByRole("link").first().getAttribute("href");
      const file = await delivered.getByRole("link").first().textContent();
      await page.goto("/flows");
      const flow = page.getByRole("row").filter({ has: page.locator('a[href$="/promotion"]') });
      const promotion = await flow.locator('a[href$="/promotion"]').first().getAttribute("href");
      const name = await flow.getByRole("rowheader").first().textContent();
      const byId: typeof PAGES = [
        { path: message ?? "", heading: () => file ?? "" },
        { path: promotion ?? "", heading: () => name ?? "" },
      ];
      for (const { path, heading, form } of [...PAGES, ...byId]) {
        const what = `${path} (${language}, ${theme})`;
        await page.goto(path);
        await expect(page.getByRole("heading", { level: 1, name: heading(t) })).toBeVisible();
        await settled(page);
        await expect(page.locator("html")).toHaveAttribute("lang", language);
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        await expectNoViolation(page, what);
        if (form !== undefined) {
          await page.getByRole("button", { name: form(t), exact: true }).click();
          await expectNoViolation(page, `${what}, its form`);
        }
        // 320 CSS pixels: the wide content scrolls inside the page, never the page itself.
        await page.setViewportSize({ width: 320, height: 800 });
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        expect.soft(overflow, `sideways scroll of ${what} at 320 pixels`).toBeLessThanOrEqual(0);
        await page.setViewportSize({ width: 1280, height: 720 });
      }
      expect(errors).toEqual([]);
    });
  }
}
