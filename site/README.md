# Documentation site

The Markdown of [`docs/`](../docs/README.md) and the [README](../README.md) of the repository as an
[Astro Starlight](https://starlight.astro.build) site, with search, published on GitHub Pages by
[`docs.yml`](../.github/workflows/docs.yml) on every merge to `main` that changes the docs.

Write in `docs/`, not here: [`scripts/sync-docs.ts`](scripts/sync-docs.ts) copies the pages into
`src/content/docs` (ignored by Git) at every build. It takes the title from the first line, adds
the edit link, turns links to other pages into links of the site and links to code into links to
GitHub, turns `#123` outside code and links into a link to the issue or pull request, and turns
mermaid blocks into diagrams. The index of `docs/` is the first page of the
guide. A new folder of `docs/` needs a section in that script and in
[`astro.config.mjs`](astro.config.mjs), or the build fails; a new page of an existing folder
needs nothing, and is last in the guide until [`GUIDE_ORDER`](scripts/sync-docs.ts) places it.

The build ends with [`scripts/check-links.ts`](scripts/check-links.ts): every link and anchor of
the built pages to the site itself must reach something. Links to other websites are left to the
weekly link check of the repository.

```sh
cd site
pnpm install
pnpm dev     # http://localhost:4321/libredi/
pnpm build   # dist/
```

The site is a pnpm project of its own, with its own lockfile and the same supply-chain rules as
the root, so that the other CI jobs do not install Astro.
