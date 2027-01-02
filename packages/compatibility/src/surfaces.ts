import { parse } from "yaml";
import type { Tree } from "./baseline.ts";

/*
 * What people rely on that no schema describes, read from the sources of a version: the metrics of
 * the dashboards they built, the alerts their Alertmanager routes, the settings of their .env, the
 * services and volumes their compose.override.yaml names, the options their cron jobs give to the
 * scripts, and the error codes they look for. Each is compared by name: one that is gone is a break,
 * a new one is not.
 */

const SOURCES =
  /^(services|packages)\/(?!.*(\/generated\/|\/testing\/|[._]test\.)).*\.(ts|tsx|go)$/;

const sources = (tree: Tree): string[] => tree.paths.filter((path) => SOURCES.test(path));

/** The arguments of a call, from the character after its parenthesis, as text. */
function callText(text: string, from: number): string {
  let depth = 1;
  let quote: string | undefined;
  for (let i = from; i < text.length; i++) {
    const char = text[i] as string;
    if (quote !== undefined) {
      if (char === "\\") i++;
      else if (char === quote) quote = undefined;
    } else if (char === '"' || char === "'" || char === "`") quote = char;
    else if (char === "(") depth++;
    else if (char === ")" && --depth === 0) return text.slice(from, i);
  }
  return text.slice(from);
}

const literals = (text: string): string[] =>
  [...text.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((match) => match[1] as string);

/** The metrics that the services register, with their type and labels. */
export function metrics(tree: Tree): Map<string, { type: string; labels: string[] }> {
  const found = new Map<string, { type: string; labels: string[] }>();
  for (const path of sources(tree)) {
    const text = tree.text(path);
    const calls = path.endsWith(".go")
      ? /\.(Counter|Gauge|Histogram)\((?=\s*"([a-z_:][a-z0-9_:]*)")/g
      : /\.(counter|gauge|histogram)\((?=\s*"([a-z_:][a-z0-9_:]*)")/g;
    for (const match of text.matchAll(calls)) {
      const call = callText(text, match.index + match[0].length);
      // The name, the help, then the labels: a list in TypeScript, the other arguments in Go.
      const labels = path.endsWith(".go")
        ? literals(call).slice(2)
        : literals(/\[([^\]]*)\]/.exec(call.slice(call.indexOf(",")))?.[1] ?? "");
      const name = match[2] as string;
      const known = found.get(name);
      found.set(name, {
        type: (match[1] as string).toLowerCase(),
        labels: [...new Set([...(known?.labels ?? []), ...labels])].sort(),
      });
    }
  }
  return found;
}

/** The metrics that the shipped alerts and dashboards read, which a script may write. */
function metricsRead(tree: Tree): Set<string> {
  const names = new Set<string>();
  for (const path of tree.paths) {
    const isRule = path === "infra/observability/prometheus/alerts.yml";
    if (!isRule && !/^infra\/observability\/grafana\/.*\.json$/.test(path)) continue;
    for (const [name] of tree.text(path).matchAll(/\blibredi_[a-z0-9_]+\b/g)) {
      names.add(name.replace(/_(bucket|sum|count)$/, ""));
    }
  }
  return names;
}

/**
 * Whether a script writes a metric for the textfile collector of node_exporter: by its whole name, or
 * by a prefix that it completes (`libredi_storage_$1`).
 */
function writtenByScripts(tree: Tree): (name: string) => boolean {
  const names = new Set<string>();
  const prefixes = new Set<string>();
  for (const path of tree.paths.filter((one) => /^scripts\/[a-z0-9-]+\.sh$/.test(one))) {
    // Not the comments: a metric only named there is not written.
    const text = tree.text(path).replace(/^\s*#.*$/gm, "");
    for (const [name] of text.matchAll(/\blibredi_[a-z0-9_]+\b/g)) names.add(name);
    for (const [, prefix] of text.matchAll(/\b(libredi_[a-z0-9]+_)(?=\$|\/)/g)) {
      prefixes.add(prefix as string);
    }
  }
  return (name) => names.has(name) || [...prefixes].some((prefix) => name.startsWith(prefix));
}

/** The names of the shipped alerts, which the routes and silences of Alertmanager match. */
function alerts(tree: Tree): Set<string> {
  const path = "infra/observability/prometheus/alerts.yml";
  if (!tree.has(path)) return new Set();
  return new Set([...tree.text(path).matchAll(/^\s*- alert: (\w+)/gm)].map((m) => m[1] as string));
}

interface Setting {
  /** The default that Compose gives it, when it gives one. */
  readonly default: string | undefined;
  /** Compose refuses to start without it. */
  readonly required: boolean;
}

/**
 * The settings of an installation: .env.example, and the variables that the Compose files read, or
 * those of them that `chosen` takes.
 */
export function settings(tree: Tree, chosen = (_: string) => true): Map<string, Setting> {
  const found = new Map<string, Setting>();
  for (const match of tree.text(".env.example").matchAll(/^([A-Z][A-Z0-9_]*)=/gm)) {
    found.set(match[1] as string, { default: undefined, required: false });
  }
  for (const path of tree.paths.filter(
    (name) => /^compose(\.[a-z]+)?\.yaml$/.test(name) && chosen(name),
  )) {
    const text = tree.text(path).replace(/^\s*#.*$/gm, "");
    for (const match of text.matchAll(/(?<!\$)\$\{([A-Z][A-Z0-9_]*)(?::?([-?])([^{}]*))?\}/g)) {
      const [, name, operator, value] = match as unknown as [string, string, string?, string?];
      const known = found.get(name);
      found.set(name, {
        default: known?.default ?? (operator === "-" && value !== "" ? value : undefined),
        required: known?.required === true || operator === "?",
      });
    }
  }
  return found;
}

interface ComposeFile {
  readonly services?: Record<string, { readonly profiles?: readonly string[] } | null>;
  readonly volumes?: Record<string, unknown>;
}

const compose = (tree: Tree) =>
  parse(tree.text("compose.yaml"), { merge: true, logLevel: "error" }) as ComposeFile;

/** The published images, without their version. */
const images = (tree: Tree): Set<string> =>
  new Set(
    [...tree.text("compose.images.yaml").matchAll(/^\s*image: ([^\s:$]+):/gm)].map(
      (match) => match[1] as string,
    ),
  );

/** Scripts that build and test Libredi: nobody's installation runs them. */
const TOOLING =
  /^scripts\/(test-|smoke-|e2e-|bench-|chaos-|generate-|scan-|staedi-|en16931-|upgrade-drill|check-(pins|derived-data|proxy|observability)\.sh)/;

/** The options of each script that an installation runs, by the script. */
export function scripts(tree: Tree): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  for (const path of tree.paths) {
    if (!/^scripts\/[a-z0-9-]+\.sh$/.test(path) || TOOLING.test(path)) continue;
    const options = new Set<string>();
    const labels =
      /^\s*((?:-[a-z]|--[a-z][a-z0-9-]*)(?:\s*\|\s*(?:-[a-z]|--[a-z][a-z0-9-]*))*)\s*\)/gm;
    for (const match of tree.text(path).matchAll(labels)) {
      for (const option of (match[1] as string).split("|")) options.add(option.trim());
    }
    found.set(path, options);
  }
  return found;
}

/** The codes that docs/validation-errors.md explains, each under its own heading. */
function documentedCodes(tree: Tree): Set<string> {
  const text = tree.text("docs/validation-errors.md");
  return new Set(
    [...text.matchAll(/^#{3,4} `([A-Z0-9_]+)`$/gm)].map((match) => match[1] as string),
  );
}

/** The constants of the sources written like a code, `FLOW_NOT_CONFIGURED`. */
function constants(tree: Tree): Set<string> {
  const found = new Set<string>();
  for (const path of sources(tree)) {
    for (const match of tree.text(path).matchAll(/["'`]([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)["'`]/g)) {
      found.add(match[1] as string);
    }
  }
  return found;
}

/**
 * The codes that the services write (`FLOW_NOT_CONFIGURED`): the constants of their sources that the
 * documentation of a user names. The others (a variable, a constant of a package) mean nothing to
 * one.
 */
export function codes(tree: Tree): Set<string> {
  const constant = /(?<![A-Z0-9_])[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+(?![A-Z0-9_])/g;
  const documented = new Set<string>();
  for (const path of tree.paths.filter((one) =>
    /^(docs|contracts|packages\/(cli|alerts))\/.*\.md$/.test(one),
  )) {
    for (const [name] of tree.text(path).matchAll(constant)) documented.add(name);
  }
  const variables = settings(tree);
  return new Set(
    [...constants(tree)].filter(
      (name) =>
        documented.has(name) && !variables.has(name) && !/^(LIBREDI|SFTPGO|OTEL)_/.test(name),
    ),
  );
}

/**
 * What is gone from one version to the other, one line each. Every surface must have something in
 * the earlier version: one that is empty was not read, and comparing it would say that all is well.
 */
export function compareSurfaces(before: Tree, after: Tree): string[] {
  const found: string[] = [];
  const gone = (names: Iterable<string>, now: { has(name: string): boolean }, what: string) => {
    const listed = [...names];
    if (listed.length === 0) throw new Error(`no ${what} is found in ${before.name}`);
    for (const name of listed) if (!now.has(name)) found.push(`${what} ${name}: is removed`);
  };

  const [metricsBefore, metricsAfter] = [metrics(before), metrics(after)];
  if (metricsBefore.size === 0) throw new Error(`no metric is found in ${before.name}`);
  for (const [name, { type, labels }] of metricsBefore) {
    const now = metricsAfter.get(name);
    if (now === undefined) {
      found.push(`metric ${name}: is removed`);
      continue;
    }
    if (now.type !== type) found.push(`metric ${name}: ${type} becomes ${now.type}`);
    for (const label of labels) {
      if (!now.labels.includes(label)) found.push(`metric ${name}: label ${label} is removed`);
    }
  }
  // Those of the scripts, as the shipped alerts and dashboards name them. One that they read and that
  // nothing wrote was never there to rely on.
  const [writtenBefore, writtenAfter] = [writtenByScripts(before), writtenByScripts(after)];
  for (const name of metricsRead(before)) {
    if (metricsBefore.has(name) || !writtenBefore(name)) continue;
    if (!metricsAfter.has(name) && !writtenAfter(name)) found.push(`metric ${name}: is removed`);
  }
  gone(alerts(before), alerts(after), "alert");

  const [settingsBefore, settingsAfter] = [settings(before), settings(after)];
  gone(settingsBefore.keys(), settingsAfter, "setting");
  for (const [name, now] of settings(after, (path) => before.has(path))) {
    const was = settingsBefore.get(name);
    if (was?.default !== undefined && was.default !== now.default) {
      found.push(`setting ${name}: default ${was.default} becomes ${now.default ?? "none"}`);
    }
    // init-env.sh, which every upgrade runs, adds to .env what it knows.
    const added = new RegExp(`\\b${name}\\b`).test(after.text("scripts/init-env.sh"));
    // A Compose file that is new asks nothing of an installation that does not use it.
    if (now.required && was?.required !== true && !added) {
      found.push(`setting ${name}: is now required, and scripts/init-env.sh does not add it`);
    }
  }

  const [composeBefore, composeAfter] = [compose(before), compose(after)];
  gone(images(before), images(after), "image");
  const names = (one: object | undefined) => new Set(Object.keys(one ?? {}));
  gone(names(composeBefore.services), names(composeAfter.services), "Compose service");
  gone(names(composeBefore.volumes), names(composeAfter.volumes), "Compose volume");
  const profiles = (file: ComposeFile) =>
    new Set(Object.values(file.services ?? {}).flatMap((service) => service?.profiles ?? []));
  gone(profiles(composeBefore), profiles(composeAfter), "Compose profile");
  for (const [name, service] of Object.entries(composeAfter.services ?? {})) {
    const was = composeBefore.services?.[name];
    if (was !== undefined && !was?.profiles?.length && service?.profiles?.length) {
      found.push(`Compose service ${name}: now starts only with a profile`);
    }
  }

  const [scriptsBefore, scriptsAfter] = [scripts(before), scripts(after)];
  if (![...scriptsBefore.values()].some((options) => options.size > 0)) {
    throw new Error(`no option of a script is found in ${before.name}`);
  }
  for (const [path, options] of scriptsBefore) {
    const now = scriptsAfter.get(path);
    if (now === undefined) found.push(`${path}: is removed`);
    else if (options.size > 0) gone(options, now, `${path}: option`);
  }

  gone(documentedCodes(before), documentedCodes(after), "error code of docs/validation-errors.md");
  gone(codes(before), constants(after), "code");
  return found;
}
