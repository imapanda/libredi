// The documentation site: the Markdown of docs/ (copied into src/content/docs by
// scripts/sync-docs.ts, with a title and links fixed) as an Astro Starlight site.
import starlight from "@astrojs/starlight";
import { defineConfig } from "astro/config";

const repository = "https://github.com/imapanda/libredi";

export default defineConfig({
  // GitHub Pages serves the project under its name; a custom domain would set these.
  site: process.env.LIBREDI_SITE_URL ?? "https://imapanda.github.io",
  base: process.env.LIBREDI_SITE_BASE ?? "/libredi",
  integrations: [
    starlight({
      title: "Libredi",
      description: "Open-source EDI gateway: EDIFACT, mappings, partners and transports",
      social: [{ icon: "github", label: "GitHub", href: repository }],
      components: { Head: "./src/components/Head.astro" },
      // Every folder of docs/ has a section (scripts/sync-docs.ts fails on one that has not), so
      // every page is in the sidebar.
      sidebar: [
        { label: "Introduction", link: "/" },
        { label: "Guide", items: [{ autogenerate: { directory: "guide" } }] },
        { label: "Decisions (ADR)", items: [{ autogenerate: { directory: "adr" } }] },
        { label: "Research", items: [{ autogenerate: { directory: "research" } }] },
      ],
    }),
  ],
});
