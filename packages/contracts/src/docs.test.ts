import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

/*
 * What the pages of docs/ name exists: the variables, the files of the repository, the routes of
 * the api, the services of Compose, the scripts of the packages and the options of scripts/. A page
 * goes on naming what a pull request renamed or removed, and an operator finds out first. Links are
 * checked by lychee (ci.yml); whether the prose is right is for a reader to judge.
 *
 * A page that must name something the repository does not have writes it as a pattern
 * (`examples/<partner>/order.edi`), or has it added to NOT_TRACKED below.
 */

const root = fileURLToPath(new URL("../../../", import.meta.url));
const read = (path: string) => readFileSync(join(root, path), "utf8");
const tracked = execFileSync(
  "git",
  ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
  { cwd: root, encoding: "utf8" },
)
  .split("\0")
  .filter((path) => path !== "" && existsSync(join(root, path)));
const files = new Set(tracked);
const folders = new Set(
  tracked.flatMap((path) => {
    const parts = path.split("/").slice(0, -1);
    return parts.map((_, n) => parts.slice(0, n + 1).join("/"));
  }),
);

/** The pages a person follows: docs/ (without the dated research), and the README files. */
const pages = tracked.filter(
  (path) =>
    (/^docs\/(?!research\/|adr\/)[^/]+\.md$/.test(path) || /(^|\/)README\.md$/.test(path)) &&
    !/^(infra\/as2-eval|site)\//.test(path),
);
const text = new Map(pages.map((page) => [page, read(page)]));

/** Every match of a pattern in a page whose groups `known` does not accept, as `line: text`. */
function misses(page: string, pattern: RegExp, known: (groups: string[]) => boolean) {
  return (text.get(page) ?? "")
    .split("\n")
    .flatMap((line, n) =>
      [...line.matchAll(pattern)]
        .filter((match) => !known(match.slice(1).map((group) => group ?? "")))
        .map((match) => `${page}:${n + 1}: ${match[0].trim()}`),
    );
}

/** The commands of a page: the lines of its code blocks, continued lines joined, and its code spans. */
function commands(page: string): string[] {
  let block = false;
  return (text.get(page) ?? "")
    .replace(/\\\n\s*/g, " ")
    .split("\n")
    .flatMap((line) => {
      if (/^\s*```/.test(line)) {
        block = !block;
        return [];
      }
      return block ? [line] : [...line.matchAll(/`([^`]+)`/g)].map(([, span = ""]) => span);
    });
}

it("has pages to check", () => {
  expect(pages.length).toBeGreaterThan(40);
  expect(pages).toContain("docs/install.md");
});

describe("the variables that the docs name", () => {
  const code = tracked
    .filter((path) => !/\.(md|png|svg|ico|woff2|edi)$/.test(path) && path !== "pnpm-lock.yaml")
    .filter((path) => !path.endsWith("/docs.test.ts"))
    .map(read)
    .join("\n");
  const names = new Set(code.match(/\b(?:LIBREDI|CONNECTORS|MCP|OTEL|POSTGRES|E2E)_[A-Z0-9_]+/g));
  /** A name that ends with an underscore stands for the variables that begin so (`LIBREDI_PROXY_*`). */
  const known = ([name = ""]: string[]) =>
    names.has(name) ||
    (/^[A-Z0-9]+_[A-Z0-9_]*_$/.test(name) && [...names].some((other) => other.startsWith(name)));

  it.each(pages)("%s", (page) => {
    expect(
      misses(page, /\b((?:LIBREDI|CONNECTORS|MCP|OTEL|POSTGRES|E2E)_[A-Z0-9_]+)/g, known),
    ).toEqual([]);
  });
});

describe("the files of the repository that the docs name", () => {
  const TOP =
    "\\.github|scripts|packages|services|contracts|infra|examples|e2e|tools|samples|site|docs";
  /** Named on purpose, and not in Git: a folder that a build makes, examples of a file to come. */
  const NOT_TRACKED = new Set([
    "services/web/dist",
    "samples/po-0042.edi",
    "contracts/canonical/v2",
  ]);

  it.each(pages)("%s", (page) => {
    expect(
      misses(page, new RegExp(`\`((?:${TOP})/[^\`\\s]+)\``, "g"), ([quoted = ""]) => {
        // `path:12`, `path#part`, `folder/` name a file too; `<id>`, `*`, `{a,b}`, `…` a pattern.
        const path = quoted.replace(/[:#].*$/, "").replace(/\/$/, "");
        if (/[*<>{}$…]/.test(path) || NOT_TRACKED.has(path)) return true;
        // From the root, or from the folder of the README that names it.
        return [path, join(dirname(page), path)].some(
          (file) => files.has(file) || folders.has(file),
        );
      }),
    ).toEqual([]);
  });
});

describe("the routes of the api that the docs name", () => {
  const spec = parse(read("contracts/openapi/api.yaml")) as {
    paths: Record<string, Record<string, unknown>>;
  };
  const shape = (path: string) =>
    path
      .replace(/^\/api(?=\/)/, "")
      .replace(/\?.*$/, "")
      .replace(/(?<=^\/environments\/)[^/]+/, "{}")
      .replace(/\{[^}]*\}|<[^>]*>|…|:[a-z]+/g, "{}")
      .replace(/[.:]+$/, "");
  const routes = new Set(
    Object.entries(spec.paths).flatMap(([path, operations]) =>
      Object.keys(operations).map((method) => `${method.toUpperCase()} ${shape(path)}`),
    ),
  );
  /** Those of SFTPGo, of the other services, and the health and metrics of every service. */
  const ELSEWHERE = /^(\/api\/v2\/|\/v1\/|\/hooks\/|\/(metrics|healthz|readyz)$)/;

  it.each(pages.filter((page) => page.startsWith("docs/")))("%s", (page) => {
    expect(
      misses(page, /`(GET|POST|PUT|PATCH|DELETE) (\/[^\s`]+)/g, ([method, path = ""]) => {
        const bare = path.replace(/^\/api(?=\/(?!v2\/))/, "");
        return (
          ELSEWHERE.test(path) || ELSEWHERE.test(bare) || routes.has(`${method} ${shape(path)}`)
        );
      }),
    ).toEqual([]);
  });
});

describe("the commands that the docs give", () => {
  const services = new Set(
    tracked
      .filter((path) => /^(e2e\/)?compose[^/]*\.yaml$/.test(path))
      .flatMap((path) => {
        // `!reset` and `!override` are tags of Compose: their values do not matter here.
        const compose = parse(read(path), { logLevel: "silent" }) as { services?: object };
        return Object.keys(compose.services ?? {});
      }),
  );
  const packages = new Map(
    tracked
      .filter((path) => /(^|\/)package\.json$/.test(path))
      .map((path) => JSON.parse(read(path)) as { name?: string; scripts?: object })
      .map(({ name, scripts }) => [name ?? "", Object.keys(scripts ?? {})]),
  );

  /** The services that the words after `docker compose` name. */
  function named(words: string[]): string[] {
    // `-f` is a file before the command (`docker compose -f x logs`), and a flag after it (`logs -f`).
    const BEFORE = /^(--(profile|file|project-name|project-directory|env-file)|-[fp])$/;
    const AFTER =
      /^(--(tail|since|until|format|timeout|wait-timeout|user|entrypoint|env|volume|workdir)|-[ntuevw])$/;
    const ONE_SERVICE = ["exec", "run"];
    const SERVICES = [
      ...ONE_SERVICE,
      ...["logs", "restart", "up", "stop", "start", "create", "ps", "kill", "pull", "build", "rm"],
    ];
    const found: string[] = [];
    let command = "";
    for (let n = 0; n < words.length; n++) {
      const word = words[n] ?? "";
      const scaled = /^--scale(?:=(.*))?$/.exec(word);
      if (scaled !== null) found.push((scaled[1] ?? words[++n] ?? "").replace(/=.*/, ""));
      else if ((command === "" ? BEFORE : AFTER).test(word)) n++;
      else if (word.startsWith("-")) continue;
      else if (command === "") command = word;
      else if (SERVICES.includes(command) && /^[a-z][a-z0-9-]*$/.test(word)) found.push(word);
      // The words after the service are the command it runs.
      if (ONE_SERVICE.includes(command) && found.length > 0) break;
    }
    return found;
  }

  it("finds the services of a command", () => {
    const of = (command: string) => named(command.split(" "));
    expect(of("logs -f --tail 20 api worker")).toEqual(["api", "worker"]);
    expect(of("-f compose.yaml --profile tls up --wait --scale worker=3 proxy")).toEqual([
      "worker",
      "proxy",
    ]);
    expect(of("run --rm --no-deps -e A=b connectors seal-public-key")).toEqual(["connectors"]);
    expect(of("exec -T postgres psql -U libredi")).toEqual(["postgres"]);
    expect(of("config --images postgres")).toEqual([]);
  });

  it.each(pages)("%s names services of Compose", (page) => {
    const wrong = commands(page).flatMap((command) =>
      [...command.matchAll(/docker +compose +([^#|;&()<>]+)/g)].flatMap(([, words = ""]) =>
        named(words.trim().split(/ +/)).filter((name) => !services.has(name)),
      ),
    );
    expect(wrong).toEqual([]);
  });

  it.each(pages)("%s names packages and their scripts", (page) => {
    expect(
      misses(
        page,
        /--filter[ =](@libredi\/[a-z0-9-]+)(?: +(run +)?([a-z][\w:-]*))?/g,
        ([name = "", , script = ""]) => {
          const scripts = packages.get(name);
          return (
            scripts !== undefined && (["", "exec"].includes(script) || scripts.includes(script))
          );
        },
      ),
    ).toEqual([]);
  });

  it.each(pages)("%s gives options that the scripts have", (page) => {
    const pattern = /((?:\.github\/)?scripts\/[a-z0-9-]+\.sh|\binstall\.sh)((?: +[^\s`|;&)]+)*)/g;
    const wrong = commands(page)
      .flatMap((command) => [...command.matchAll(pattern)])
      .flatMap(([, script = "", args = ""]) => {
        const path = script.includes("/") ? script : `scripts/${script}`;
        if (!files.has(path)) return [script];
        const source = read(path);
        return (args.match(/(?<= )--[a-z][a-z-]*/g) ?? [])
          .filter((option) => !new RegExp(`${option}(?![\\w-])`).test(source))
          .map((option) => `${script} ${option}`);
      });
    expect(wrong).toEqual([]);
  });
});
