import { charactersBetween, decode, lineStartOf } from "./encoding.ts";
import { FormatError, type Position, shownName, TooLargeError } from "./errors.ts";
import type { DescribedJson, JsonField, JsonFormat } from "./json.ts";
import { MAX_NAMES, MAX_TEXT } from "./limits.ts";
import type { ReadLimits } from "./records.ts";
import {
  DocumentCollector,
  ItemCounter,
  ItemReader,
  type Plan,
  type PlanNode,
  type PlannedField,
} from "./tree.ts";
import { inOnePiece, type JsonObject, trimBlanks } from "./values.ts";

/*
 * Reads a JSON or JSON Lines file described by a format. JSON.parse is not used: it reads 12.10 as
 * 12.1 and 12345678901234567890 as 12345678901234567000, keeps one of two properties of the same
 * name without a word, and does not say where a value was. Here a number is its text, and the
 * values go to the documents as they come, without the objects of the file between.
 */

/** Objects and arrays inside one another. */
export const MAX_DEPTH = 100;
/** The largest power of ten of a number written with an exponent, either way. */
const MAX_EXPONENT = 100;

type Scalar = { kind: "string" | "number" | "boolean"; text: string } | { kind: "null"; text: "" };

/** Reads the documents of a JSON file. `file` is its name, for the messages. */
export function readJson(
  format: JsonFormat & DescribedJson,
  bytes: Uint8Array,
  file = "file.json",
  limits: ReadLimits = {},
): JsonObject[] {
  const { text, offsetOf } = decode(bytes, "utf-8", file);
  return new JsonReader(format, text, offsetOf, file, limits).documents();
}

class JsonReader {
  readonly #format: JsonFormat & DescribedJson;
  readonly #text: string;
  readonly #offsetOf: (index: number) => number;
  readonly #file: string;
  readonly #collector: DocumentCollector<JsonField>;
  readonly #counter: ItemCounter;
  readonly #ignores: boolean;
  /** The names and numbers that lead to the value being read. */
  readonly #path: (string | number)[] = [];
  #index = 0;
  /** Whether the array of the documents is in the file. */
  #held = false;

  constructor(
    format: JsonFormat & DescribedJson,
    text: string,
    offsetOf: (index: number) => number,
    file: string,
    limits: ReadLimits,
  ) {
    this.#counter = new ItemCounter(limits);
    this.#format = format;
    this.#text = text;
    this.#offsetOf = offsetOf;
    this.#file = file;
    this.#collector = new DocumentCollector(format.tree, limits);
    this.#ignores = format.tree.unknown === "ignore";
  }

  documents(): JsonObject[] {
    const { plan, layout } = this.#format;
    const fileItem = new ItemReader(plan);
    const document = plan.node.record;
    if (layout === "lines") this.#lines(document as Plan<JsonField>);
    else {
      this.#space();
      const start = this.#index;
      if (layout === "document") this.#item(document as Plan<JsonField>);
      else {
        this.#node(plan.node, fileItem);
        // Without it there are no documents, which would look like a file that has none.
        if (!this.#held) {
          this.#fail(`has no ${this.#format.wrapper}, where the format has its documents`, start);
        }
      }
      fileItem.finish(() => this.#position(start));
      this.#space();
      if (this.#index < this.#text.length) this.#fail("holds something after its end");
    }
    return this.#collector.finish(layout === "array" ? fileItem.value : undefined);
  }

  #lines(document: Plan<JsonField>): void {
    while (this.#index < this.#text.length) {
      const start = this.#index;
      this.#space(true);
      if (this.#index === this.#text.length || this.#text[this.#index] === "\n") {
        // Spaces at the very end are not a line.
        if (this.#index === this.#text.length && this.#index > start) return;
        if (this.#format.blankLines === "error") this.#fail("is empty");
        this.#index++;
        continue;
      }
      const at = this.#index;
      this.#item(document);
      const lineEnd = this.#text.indexOf("\n", at);
      if (lineEnd >= 0 && lineEnd < this.#index) {
        this.#fail("is on several lines: JSON Lines has one document on each", at);
      }
      this.#space(true);
      const next = this.#text[this.#index];
      if (next !== undefined && next !== "\n") {
        this.#fail("holds something after its document: JSON Lines has one on each line");
      }
      this.#index++;
    }
  }

  /** One item of a record: a document, a row, or an item of a list. */
  #item(plan: Plan<JsonField>, parent?: ItemReader<JsonField>): void {
    const item = new ItemReader(plan);
    const start = this.#index;
    const at = () => this.#position(start);
    this.#counter.add(at);
    if (plan.node.field === undefined && this.#text[start] !== "{") {
      this.#fail(`is ${this.#what()}, and the format reads an object`);
    }
    this.#node(plan.node, item);
    item.finish(at);
    if (plan.isDocument) this.#collector.add(item.value, at);
    else parent?.add(plan.source as string, item.value);
  }

  /** Reads the value at the index, as the format describes it. */
  #node(node: PlanNode<JsonField>, item: ItemReader<JsonField>): void {
    const first = this.#text[this.#index];
    if (node.record?.isDocument) this.#held = true;
    if (node.field) this.#field(node.field, item);
    // Null where an object or an array is expected: it holds no value.
    else if (first === "n") this.#scalar();
    else if (node.record) {
      const { record } = node;
      if (first !== "[") this.#fail(`is ${this.#what()}, and the format reads an array`);
      this.#array((index) => {
        this.#path.push(index);
        this.#item(record, item);
        this.#path.pop();
      });
    } else {
      if (first !== "{") this.#fail(`is ${this.#what()}, and the format reads an object`);
      this.#properties(node, item);
    }
  }

  /** The properties of an object, each one that the format describes. */
  #properties(node: PlanNode<JsonField>, item: ItemReader<JsonField>): void {
    this.#object((name, at) => {
      const child = node.children.get(name);
      this.#path.push(name);
      if (child === undefined) {
        if (!this.#ignores) {
          this.#fail(
            "is not described by the format; unknown: ignore leaves out what it does not describe",
            at,
          );
        }
        this.#skip();
      } else {
        this.#node(child, item);
      }
      this.#path.pop();
    });
  }

  #field(field: PlannedField<JsonField>, item: ItemReader<JsonField>): void {
    const { column } = field;
    const start = this.#index;
    const first = this.#text[start];
    if (first === "{" || first === "[") {
      this.#fail(`is ${this.#what()}, and the format reads a value`);
    }
    const scalar = this.#scalar();
    const at = () => this.#position(start);
    if (scalar.kind === "null") {
      item.set(field, "", at);
      return;
    }
    if (scalar.kind !== column.kind) {
      const hint =
        scalar.kind === "number" && column.type === "string" && column.value === undefined
          ? " (give the field a type: integer or decimal)"
          : column.type === "decimal" || column.type === "integer"
            ? ` (numbers: ${scalar.kind === "string" ? "string" : "number"})`
            : "";
      this.#fail(`is a ${scalar.kind}, and the format reads a ${column.kind}${hint}`, start);
    }
    this.#checkLength(scalar.text.length, start);
    if (scalar.text !== "") this.#counter.addValue(at);
    let { text } = scalar;
    if (scalar.kind === "number") text = this.#number(column, text, start);
    else if (column.type !== "string" || this.#format.trimValues) text = trimBlanks(text);
    item.set(field, text, at);
  }

  /** The text of a JSON number as a document has it: without an exponent, and not one digit less. */
  #number(column: JsonField, literal: string, start: number): string {
    const [digits = "", power] = literal.split(/[eE]/);
    let text = digits;
    if (power !== undefined) {
      const exponent = Number(power);
      if (Math.abs(exponent) > MAX_EXPONENT) {
        this.#fail(`${literal} has an exponent above ${MAX_EXPONENT}`, start);
      }
      text = shift(digits, exponent);
    }
    // 12.0 is the whole number 12: some tools write every number with a decimal.
    const whole = column.type === "integer" || column.impliedDecimals || column.value !== undefined;
    return whole ? text.replace(/^(-?[0-9]+)\.0+$/, "$1") : text;
  }

  // The syntax of JSON (RFC 8259), strictly.

  #object(property: (name: string, at: number) => void): void {
    this.#inside(() => {
      if (this.#take("}")) return;
      // In what is left out too: which of two values a tool would keep is nobody's guess.
      const names = new Set<string>();
      do {
        this.#space();
        const at = this.#index;
        if (this.#text[at] !== '"')
          this.#fail(`is ${this.#what()} where a property name should be`);
        const name = this.#string();
        if (names.has(name)) {
          this.#path.push(name);
          this.#fail("comes a second time in the same object", at);
        }
        if (names.size === MAX_NAMES) {
          throw new TooLargeError("names", MAX_NAMES, this.#position(at));
        }
        names.add(name);
        this.#space();
        if (!this.#take(":")) this.#fail(`is ${this.#what()} where ":" should be`);
        this.#space();
        property(name, at);
        this.#space();
      } while (this.#take(","));
      if (!this.#take("}")) this.#fail(`is ${this.#what()} where "," or "}" should be`);
    });
  }

  #array(each: (index: number) => void): void {
    this.#inside(() => {
      if (this.#take("]")) return;
      let index = 0;
      do {
        this.#space();
        each(index++);
        this.#space();
      } while (this.#take(","));
      if (!this.#take("]")) this.#fail(`is ${this.#what()} where "," or "]" should be`);
    });
  }

  #depth = 0;

  #inside(read: () => void): void {
    if (this.#depth === MAX_DEPTH) {
      this.#fail(`is inside ${MAX_DEPTH} objects and arrays, the most a file may have`);
    }
    this.#depth++;
    this.#index++;
    this.#space();
    read();
    this.#depth--;
  }

  /** Passes over a value that the format does not describe, which must still be JSON. */
  #skip(): void {
    const first = this.#text[this.#index];
    if (first === "{") this.#object(() => this.#skip());
    else if (first === "[") this.#array(() => this.#skip());
    else this.#scalar(false);
  }

  /** A value that is not an object nor an array. A text that is not kept is checked, and is "". */
  #scalar(kept = true): Scalar {
    const text = this.#text;
    const start = this.#index;
    if (text[start] === '"') return { kind: "string", text: this.#string(kept) };
    for (const word of ["true", "false", "null"] as const) {
      if (!text.startsWith(word, start)) continue;
      this.#index += word.length;
      return word === "null" ? { kind: "null", text: "" } : { kind: "boolean", text: word };
    }
    const digits = () => {
      const from = this.#index;
      for (let c = text.charCodeAt(this.#index); c >= 48 && c <= 57; ) {
        c = text.charCodeAt(++this.#index);
      }
      return this.#index > from;
    };
    this.#take("-");
    const zero = this.#take("0");
    if (!zero && !digits()) {
      this.#index = start;
      this.#fail(`is ${this.#what()} where a value should be`);
    }
    if (this.#take(".") && !digits()) this.#fail("has a decimal point without decimals", start);
    if (this.#take("e") || this.#take("E")) {
      if (!this.#take("-")) this.#take("+");
      if (!digits()) this.#fail("has an exponent without digits", start);
    }
    return { kind: "number", text: text.slice(start, this.#index) };
  }

  #string(kept = true): string {
    const text = this.#text;
    const start = this.#index++;
    let value = "";
    let from = this.#index;
    // Where the second half of a character must be, after an escape that is the first half.
    let half = -1;
    const broken = () =>
      this.#fail(
        "a text holds \\u0000 or half of a character, which no other file can have",
        start,
      );
    for (;;) {
      const at = this.#index;
      const code = text.charCodeAt(at);
      if (Number.isNaN(code)) this.#fail("a text is never closed", start);
      if (code === 34) break;
      if (code < 32)
        this.#fail("a text holds a line break or another control character, not escaped");
      if (code !== 92) {
        this.#index++;
        continue;
      }
      const character = this.#escape();
      const unit = character.charCodeAt(0);
      const isSecond = unit >= 0xdc00 && unit <= 0xdfff;
      if (unit === 0 || (half >= 0 ? half !== at || !isSecond : isSecond)) broken();
      half = unit >= 0xd800 && unit <= 0xdbff ? this.#index : -1;
      if (kept) {
        value += text.slice(from, at) + character;
        this.#checkLength(value.length, start);
      }
      from = this.#index;
    }
    if (half >= 0) broken();
    if (kept) value += text.slice(from, this.#index);
    this.#index++;
    if (!kept) return "";
    this.#checkLength(value.length, start);
    return inOnePiece(value);
  }

  #checkLength(length: number, start: number): void {
    if (length > MAX_TEXT) throw new TooLargeError("textLength", MAX_TEXT, this.#position(start));
  }

  #escape(): string {
    const char = this.#text[this.#index + 1];
    if (char === "u") {
      const hex = this.#text.slice(this.#index + 2, this.#index + 6);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) this.#fail("\\u needs four hexadecimal digits");
      this.#index += 6;
      return String.fromCharCode(Number.parseInt(hex, 16));
    }
    const value = char === undefined ? undefined : ESCAPES.get(char);
    if (value === undefined) this.#fail(`\\${char ?? ""} is not an escape of JSON`);
    this.#index += 2;
    return value as string;
  }

  #take(char: string): boolean {
    if (this.#text[this.#index] !== char) return false;
    this.#index++;
    return true;
  }

  /** Passes over spaces, line breaks included unless each line is on its own. */
  #space(inLine = false): void {
    for (;;) {
      const char = this.#text[this.#index];
      if (char === " " || char === "\t" || char === "\r" || (char === "\n" && !inLine))
        this.#index++;
      else return;
    }
  }

  /** What is at the index, in words. */
  #what(): string {
    const char = this.#text[this.#index];
    if (char === undefined) return "the end of the file";
    if (char === "{") return "an object";
    if (char === "[") return "an array";
    if (char === '"') return "a text";
    if (char === "-" || (char >= "0" && char <= "9")) return "a number";
    const word = /^[A-Za-z]{1,20}/.exec(this.#text.slice(this.#index, this.#index + 20));
    return word
      ? word[0]
      : JSON.stringify(String.fromCodePoint(this.#text.codePointAt(this.#index) ?? 0));
  }

  #fail(reason: string, index = this.#index): never {
    throw new FormatError(reason, this.#position(index));
  }

  #position(index: number): Position {
    const text = this.#text;
    const lineStart = lineStartOf(text, index);
    let line = 1;
    for (let i = text.indexOf("\n"); i >= 0 && i < lineStart; i = text.indexOf("\n", i + 1)) line++;
    return {
      file: this.#file,
      line,
      character: charactersBetween(text, lineStart, index) + 1,
      offset: this.#offsetOf(index),
      // A JSON Pointer (RFC 6901).
      ...(this.#path.length === 0
        ? {}
        : {
            node: this.#path
              .map(
                (step) => `/${shownName(String(step)).replaceAll("~", "~0").replaceAll("/", "~1")}`,
              )
              .join(""),
          }),
    };
  }
}

const ESCAPES = new Map([
  ['"', '"'],
  ["\\", "\\"],
  ["/", "/"],
  ["b", "\b"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
]);

/** Moves the point of a decimal number, by adding zeros where there is no digit. */
function shift(number: string, exponent: number): string {
  const negative = number.startsWith("-");
  const [whole = "", decimals = ""] = (negative ? number.slice(1) : number).split(".");
  const digits = whole + decimals;
  const point = whole.length + exponent;
  const padded = point <= 0 ? "0".repeat(1 - point) + digits : digits.padEnd(point, "0");
  const at = Math.max(point, 1);
  const left = padded.slice(0, at).replace(/^0+(?=[0-9])/, "");
  const right = padded.slice(at);
  return `${negative ? "-" : ""}${left}${right === "" ? "" : `.${right}`}`;
}
