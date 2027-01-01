/*
 * Copies the Markdown of docs/ (and the README of the repository, as the home page) into
 * src/content/docs, where Starlight reads it. The files of docs/ stay plain Markdown that reads
 * well on GitHub; this adds what the site needs:
 *
 * - the title, from the first line (`# Title`), into the front matter, and the edit link;
 * - the place: the pages at the top of docs/ under guide/ (docs/README.md, the index with a line
 *   per page, is guide/ itself), those of docs/adr/ under adr/, those of docs/research/ under
 *   research/;
 * - links: to another page of docs/, the page of the site; to anything else of the repository
 *   (code, contracts, samples), the file on GitHub; and `#123`, outside code and links, the issue
 *   or pull request 123 on GitHub (references.ts);
 * - ```mermaid blocks as <pre class="mermaid">, which the head of the site draws.
 *
 * A folder of docs/ that the site has no section for fails the build, so that no page is left out
 * of the sidebar.
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, posix, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { linkReferences, REPOSITORY } from "./references.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const docs = join(root, "docs");
const out = fileURLToPath(new URL("../src/content/docs/", import.meta.url));
const base = `${(process.env["LIBREDI_SITE_BASE"] ?? "/libredi").replace(/\/+$/, "")}/`;

/** The folders of docs/ and where their pages go on the site. The top of docs/ is the guide. */
const SECTIONS: Record<string, string> = { "": "guide", adr: "adr", research: "research" };
/**
 * Order of the guide in the sidebar: what Libredi is, how to install and build it, how to write
 * a mapping, how the services work, how to run it, then the checklists. A page that is not here
 * follows, by title, so a new page appears without a change here.
 */
const GUIDE_ORDER = [
  "README", // the index of docs/, the landing page of the guide
  "vision",
  "architecture",
  "roadmap",
  "production-readiness",
  "install",
  "tutorial-first-flow",
  "starting-flows",
  "development",
  "partner-onboarding",
  "mapping-reference",
  "partner-overrides",
  "validation-errors",
  "registry-generator",
  "translator",
  "connectors",
  "sftp-gateway",
  "mcp-local",
  "mcp-remote",
  "console",
  "operations",
  "runbook",
  "security-operations",
  "troubleshooting",
  "observability",
  "health-dashboards",
  "monitoring",
  "backup",
  "point-in-time-recovery",
  "disaster-recovery",
  "upgrades",
  "release-checklist",
  "go-live-checklist",
  "pilot",
  "pilot-exit-criteria",
  "accessibility",
  "performance",
  "threat-model",
  "ci-cd",
];

function markdownFiles(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return markdownFiles(path);
    return entry.name.endsWith(".md") ? [path] : [];
  });
}

/** The path of a page of the site, from the root of the repository, or undefined if it has none. */
function pageOf(fromRoot: string): string | undefined {
  if (fromRoot === "README.md") return "";
  if (!fromRoot.startsWith("docs/") || !fromRoot.endsWith(".md")) return undefined;
  const inDocs = fromRoot.slice("docs/".length, -".md".length);
  if (inDocs === "README") return "guide/";
  const folder = posix.dirname(inDocs) === "." ? "" : posix.dirname(inDocs);
  const section = SECTIONS[folder];
  if (section === undefined) return undefined;
  return `${section}/${posix.basename(inDocs).toLowerCase()}/`;
}

/** Where a link of a file goes on the site. External links and anchors are kept. */
function rewrite(link: string, fileFromRoot: string): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(link) || link.startsWith("#") || link.startsWith("/"))
    return link;
  const [path = "", anchor] = link.split("#", 2);
  const fragment = anchor === undefined ? "" : `#${anchor}`;
  const target = posix.normalize(posix.join(posix.dirname(fileFromRoot), decodeURI(path)));
  if (target.startsWith("..")) return link;
  const page = pageOf(target);
  if (page !== undefined) return `${base}${page}${fragment}`;
  // A folder of docs/ with a section: its first page.
  const section = target.startsWith("docs/")
    ? SECTIONS[target.slice(5).replace(/\/$/, "")]
    : undefined;
  if (section !== undefined && section !== "guide") {
    const first = markdownFiles(join(root, target)).sort()[0];
    if (first !== undefined) return `${base}${pageOf(relative(root, first))}${fragment}`;
  }
  let kind = "blob";
  try {
    if (statSync(join(root, target)).isDirectory()) kind = "tree";
  } catch {
    // A file that does not exist (yet): GitHub says so better than a broken page.
  }
  return `${REPOSITORY}/${kind}/main/${target}${fragment}`;
}

const escapeHtml = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** The body of a page: links rewritten and Mermaid blocks made drawable, code left alone. */
function body(markdown: string, fileFromRoot: string): string {
  const lines = markdown.split("\n");
  const result: string[] = [];
  let fence: string | undefined;
  let mermaid: string[] | undefined;
  for (const line of lines) {
    const opening = /^(\s*)(`{3,}|~{3,})\s*([\w-]*)/.exec(line);
    if (fence === undefined && opening !== null) {
      fence = opening[2];
      if (opening[3] === "mermaid") mermaid = [];
      else result.push(line);
      continue;
    }
    if (fence !== undefined) {
      if (line.trim().startsWith(fence) && line.trim().replaceAll(fence[0] as string, "") === "") {
        fence = undefined;
        if (mermaid !== undefined) {
          // An HTML block ends at a blank line: Mermaid does not need them.
          const diagram = mermaid.filter((text) => text.trim() !== "").map(escapeHtml);
          result.push(`<pre class="mermaid">${diagram.join("\n")}</pre>`);
          mermaid = undefined;
        } else result.push(line);
      } else if (mermaid !== undefined) mermaid.push(line);
      else result.push(line);
      continue;
    }
    // The `](target)` of inline links and images, [text](target) and ![alt](target), outside
    // fenced code. Matching the end of the text only also finds the link around a badge,
    // [![alt](image)](target), where the text itself holds a `]`.
    // The `#123` left in the text become links to the issue or pull request (references.ts).
    result.push(
      linkReferences(
        line.replace(/\]\(([^)\s]+)(\s+"[^"]*")?\)/g, (_all, target, title) => {
          return `](${rewrite(target, fileFromRoot)}${title ?? ""})`;
        }),
      ),
    );
  }
  return result.join("\n");
}

function page(fromRoot: string, order: number | undefined): { path: string; text: string } {
  const markdown = readFileSync(join(root, fromRoot), "utf8");
  const [first = "", ...rest] = markdown.split("\n");
  const title = /^#\s+(.+)$/.exec(first)?.[1]?.trim();
  if (title === undefined) throw new Error(`${fromRoot}: the first line is not a "# Title"`);
  const where = pageOf(fromRoot);
  if (where === undefined) {
    const folder = posix.dirname(fromRoot.slice("docs/".length));
    throw new Error(
      `${fromRoot}: the site has no section for docs/${folder}/; add it to SECTIONS in site/scripts/sync-docs.ts and to the sidebar in site/astro.config.mjs`,
    );
  }
  const front = [
    "---",
    `title: ${JSON.stringify(title)}`,
    `editUrl: ${JSON.stringify(`${REPOSITORY}/edit/main/${fromRoot}`)}`,
    ...(order === undefined ? [] : ["sidebar:", `  order: ${order}`]),
    "---",
    "",
  ];
  return {
    path: where === "" || where === "guide/" ? `${where}index.md` : `${where.slice(0, -1)}.md`,
    text: `${front.join("\n")}${body(rest.join("\n"), fromRoot).replace(/^\n+/, "")}`,
  };
}

rmSync(out, { recursive: true, force: true });
const files = [
  "README.md",
  ...markdownFiles(docs).map((file) => relative(root, file).split("\\").join("/")),
];
for (const file of files) {
  const name = posix.basename(file, ".md");
  const at =
    file.startsWith("docs/") && !file.slice(5).includes("/") ? GUIDE_ORDER.indexOf(name) : -1;
  const { path, text } = page(file, at === -1 ? undefined : at + 1);
  const target = join(out, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text);
}
process.stdout.write(`${files.length} pages written to ${relative(root, out)}\n`);
