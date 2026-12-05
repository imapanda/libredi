/*
 * Checks the links of the built site (dist/): every link and image to the site itself must reach a
 * file, and every `#anchor` a heading or an id of its page. Links to other websites are left to
 * lychee (links.yml, weekly) so that a slow website never fails a build. Run by `pnpm build`.
 *
 * A link to a `.md` file is a link that scripts/sync-docs.ts did not turn into a page of the site
 * or a file on GitHub: it would be broken on the site, and fails the check.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";

const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const base = (process.env["LIBREDI_SITE_BASE"] ?? "/libredi").replace(/\/+$/, "");

function htmlFiles(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    // The search index (pagefind/) holds fragments of pages, not pages.
    if (entry.isDirectory()) return entry.name === "pagefind" ? [] : htmlFiles(path);
    return entry.name.endsWith(".html") ? [path] : [];
  });
}

const pages = new Map<string, { url: string; html: string; ids: Set<string> }>();
for (const file of htmlFiles(dist)) {
  const html = readFileSync(file, "utf8");
  const inDist = `/${file.slice(dist.length)}`;
  const url = `${base}${inDist.endsWith("/index.html") ? inDist.slice(0, -"index.html".length) : inDist}`;
  const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1] as string));
  pages.set(file, { url, html, ids });
}

/** The file of dist/ that a path of the site reaches, if any. */
function fileOf(path: string): string | undefined {
  const inDist = path.slice(base.length) || "/";
  return [join(dist, inDist), join(dist, inDist, "index.html"), join(dist, `${inDist}.html`)].find(
    (candidate) => existsSync(candidate) && statSync(candidate).isFile(),
  );
}

const problems: string[] = [];
let checked = 0;
for (const { url, html } of pages.values()) {
  for (const match of html.matchAll(/\s(?:href|src)="([^"]*)"/g)) {
    const link = (match[1] as string).replaceAll("&amp;", "&");
    if (link === "" || /^(mailto:|tel:|data:)/i.test(link)) continue;
    if (/^[a-z][a-z0-9+.-]*:/i.test(link)) continue; // another website
    const [withoutAnchor = "", anchor] = link.split("#", 2);
    const path = withoutAnchor.split("?")[0] as string;
    if (/\.md$/.test(path)) {
      problems.push(`${url}: ${link} links to a Markdown file`);
      continue;
    }
    const target =
      path === "" ? url : path.startsWith("/") ? path : posix.normalize(posix.join(url, path));
    if (target !== base && !target.startsWith(`${base}/`)) {
      problems.push(`${url}: ${link} leaves the site (base ${base})`);
      continue;
    }
    checked++;
    const file = fileOf(target);
    if (file === undefined) {
      problems.push(`${url}: ${link} reaches no file`);
      continue;
    }
    const wanted = anchor === undefined ? "" : decodeURIComponent(anchor);
    if (wanted !== "" && file.endsWith(".html") && !pages.get(file)?.ids.has(wanted)) {
      problems.push(`${url}: ${link} reaches no heading or id #${wanted}`);
    }
  }
}

if (problems.length > 0) {
  console.error(`${problems.length} broken link(s) in the site:\n${problems.join("\n")}`);
  process.exit(1);
}
console.info(`${checked} links to the site checked in ${pages.size} pages: none broken`);
