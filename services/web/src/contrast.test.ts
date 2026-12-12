import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/*
 * What axe cannot do in jsdom, which has no layout nor computed colours: the contrast of the
 * colours of the design (WCAG 1.4.3 text, 1.4.11 non-text, 2.4.11 focus), in the light theme, the
 * dark theme and the theme of the system, and, on the text of the style sheets, two properties
 * that a person would otherwise check by hand: nothing moves without a guard for
 * prefers-reduced-motion, and wide content scrolls inside the page (reflow, WCAG 1.4.10).
 */

const SRC = import.meta.dirname;
const STYLES = readFileSync(join(SRC, "styles.css"), "utf8");
const MAPPINGS = readFileSync(join(SRC, "features/mappings/mappings.css"), "utf8");

// --- A small reader of CSS: enough for these style sheets (no strings with braces).

const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");

type Rule = { guards: string[]; selector: string; body: string };

/** Every rule, flattened, with the at-rules around it (media queries) in `guards`. */
function rules(css: string, guards: string[] = []): Rule[] {
  const out: Rule[] = [];
  const text = stripComments(css);
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf("{", i);
    if (open < 0) break;
    let depth = 1;
    let j = open + 1;
    while (j < text.length && depth > 0) {
      if (text[j] === "{") depth++;
      if (text[j] === "}") depth--;
      j++;
    }
    const head = text.slice(i, open).trim();
    const body = text.slice(open + 1, j - 1);
    if (head.startsWith("@media") || head.startsWith("@supports")) {
      out.push(...rules(body, [...guards, head]));
    } else {
      out.push({ guards, selector: head.replace(/\s+/g, " "), body });
    }
    i = j;
  }
  return out;
}

function declarations(body: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const part of body.split(";")) {
    const colon = part.indexOf(":");
    if (colon > 0) map.set(part.slice(0, colon).trim(), part.slice(colon + 1).trim());
  }
  return map;
}

/** The custom properties of the rule with this selector (and guard, when given). */
function tokens(css: string, selector: string, guard?: string): Record<string, string> {
  const found = rules(css).filter(
    (rule) =>
      rule.selector === selector &&
      (guard === undefined ? rule.guards.length === 0 : rule.guards.join(" ") === guard),
  );
  expect(found, `rule "${selector}" ${guard ?? ""}`).toHaveLength(1);
  const result: Record<string, string> = {};
  for (const [name, value] of declarations(found[0]?.body ?? "")) {
    if (name.startsWith("--")) result[name] = value;
  }
  return result;
}

// --- WCAG 2.x contrast.

function luminance(hex: string): number {
  const match = /^#([0-9a-f]{6})$/i.exec(hex);
  if (match === null) throw new Error(`not a #rrggbb colour: ${hex}`);
  const digits = match[1] ?? "";
  const [r, g, b] = [0, 2, 4].map((at) => {
    const channel = Number.parseInt(digits.slice(at, at + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0);
}

function ratio(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** A failure names the pair of tokens, their colours and the ratio. */
function atLeast(
  minimum: number,
  theme: string,
  set: Record<string, string>,
  a: string,
  b: string,
) {
  const colourA = set[a];
  const colourB = set[b];
  if (colourA === undefined || colourB === undefined) {
    throw new Error(`${theme}: ${a} or ${b} is not defined`);
  }
  const value = ratio(colourA, colourB);
  expect(
    value >= minimum,
    `${theme}: ${a} ${colourA} on ${b} ${colourB} is ${value.toFixed(2)}:1, ${minimum}:1 is needed`,
  ).toBe(true);
}

const MEDIA = "@media (prefers-color-scheme: dark)";
const THEMES = {
  light: tokens(STYLES, ":root"),
  dark: tokens(STYLES, ':root[data-theme="dark"]'),
  "system dark": tokens(STYLES, ':root:not([data-theme="light"])', MEDIA),
};
// A dark block inherits the tokens it does not redefine from the light one.
const resolved = (name: keyof typeof THEMES) => ({ ...THEMES.light, ...THEMES[name] });

const MAPPING_THEMES = {
  light: tokens(MAPPINGS, ".mapping-editor"),
  dark: tokens(MAPPINGS, ':root[data-theme="dark"] .mapping-editor'),
  "system dark": tokens(MAPPINGS, ':root:not([data-theme="light"]) .mapping-editor', MEDIA),
};

describe("the dark themes", () => {
  it("the dark theme and the theme of a dark system are the same colours", () => {
    expect(THEMES["system dark"]).toEqual(THEMES.dark);
    expect(MAPPING_THEMES["system dark"]).toEqual(MAPPING_THEMES.dark);
  });
});

describe.each(Object.keys(THEMES) as (keyof typeof THEMES)[])("contrast, %s theme", (name) => {
  const set = resolved(name);

  it.each(["--color-text", "--color-muted", "--color-accent", "--color-danger"])(
    "%s, as text, on the page and on a surface (4.5:1)",
    (text) => {
      atLeast(4.5, name, set, text, "--color-bg");
      atLeast(4.5, name, set, text, "--color-surface");
    },
  );

  it("the text of a button on its accent colour (4.5:1)", () => {
    atLeast(4.5, name, set, "--color-accent-text", "--color-accent");
  });

  it("the focus outline on the page and on a surface (3:1)", () => {
    atLeast(3, name, set, "--color-focus", "--color-bg");
    atLeast(3, name, set, "--color-focus", "--color-surface");
  });

  it("the border of a field, a select, a tab on the page and on a surface (3:1)", () => {
    atLeast(3, name, set, "--color-field-border", "--color-bg");
    atLeast(3, name, set, "--color-field-border", "--color-surface");
  });

  it("the accent, drawn as a border or a mark, on the page and on a surface (3:1)", () => {
    atLeast(3, name, set, "--color-accent", "--color-bg");
    atLeast(3, name, set, "--color-accent", "--color-surface");
  });
});

describe.each(Object.keys(MAPPING_THEMES) as (keyof typeof MAPPING_THEMES)[])(
  "contrast of the mapping editor, %s theme",
  (name) => {
    const set = { ...resolved(name), ...MAPPING_THEMES[name] };

    it.each([
      "--token-string",
      "--token-number",
      "--token-variable",
      "--token-function",
      "--token-keyword",
      "--token-comment",
    ])("the syntax colour %s on the page and on a surface (4.5:1)", (token) => {
      atLeast(4.5, name, set, token, "--color-bg");
      atLeast(4.5, name, set, token, "--color-surface");
    });

    it("the text on a field of low confidence and on an error mark (4.5:1)", () => {
      atLeast(4.5, name, set, "--color-text", "--low-bg");
      atLeast(4.5, name, set, "--color-text", "--error-mark");
    });

    it("the mark of a low confidence on the page and on its background (3:1)", () => {
      atLeast(3, name, set, "--low-border", "--color-bg");
      atLeast(3, name, set, "--low-border", "--low-bg");
    });
  },
);

describe("the style sheets", () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) walk(path);
      else if (path.endsWith(".css")) files.push(path);
    }
  };
  walk(SRC);
  const all = files.flatMap((file) => rules(readFileSync(file, "utf8")));
  const names = (rule: Rule) => rule.selector.split(",").map((part) => part.trim());

  it("draws fields and tabs with the field border token, not the decorative one", () => {
    for (const selector of ["input", "select", "textarea", '.tab-list [role="tab"]']) {
      const rule = all.find(
        (candidate) =>
          names(candidate).includes(selector) && declarations(candidate.body).has("border"),
      );
      expect(rule, `a rule with a border for ${selector}`).toBeDefined();
      expect(declarations(rule?.body ?? "").get("border"), selector).toContain(
        "--color-field-border",
      );
    }
  });

  it("has no colour literal outside the blocks of tokens", () => {
    const stray = all
      .filter((rule) => ![...declarations(rule.body).keys()].some((key) => key.startsWith("--")))
      .filter((rule) => /#[0-9a-f]{3,8}\b/i.test(rule.body))
      .map((rule) => rule.selector);
    expect(stray).toEqual([]);
  });

  it("moves nothing without a guard for prefers-reduced-motion", () => {
    const moving = all
      .filter((rule) =>
        /(^|;|\s)(animation|transition)[\w-]*\s*:|scroll-behavior\s*:\s*smooth/.test(rule.body),
      )
      .filter((rule) => !rule.guards.some((guard) => guard.includes("prefers-reduced-motion")))
      .map((rule) => rule.selector);
    expect(moving).toEqual([]);
  });

  it("lets wide content scroll inside the page, so that 320 px does not scroll the page", () => {
    const scrolls = (selector: string) =>
      all.some(
        (rule) =>
          rule.guards.length === 0 &&
          names(rule).includes(selector) &&
          /^(auto|scroll)$/.test(declarations(rule.body).get("overflow-x") ?? ""),
      );
    // Tables, the segments and the tree of a document sit in main, which scrolls sideways.
    expect(scrolls("main"), "main scrolls sideways").toBe(true);
    expect(scrolls(".document-form"), "the two forms of a document scroll").toBe(true);
    const nav = all.find((rule) => rule.selector === ".app-header nav ul");
    expect(declarations(nav?.body ?? "").get("flex-wrap"), "the navigation wraps").toBe("wrap");
  });
});
