import { DocumentError, layoutFor, type MessageDocument } from "./document.ts";
import type { ElementLayout, MessageLayout, NodeLayout } from "./layout.ts";
import type { RegistryView } from "./registry.ts";
import type { Separators } from "./separators.ts";
import {
  type InterchangeData,
  type InterchangeSettings,
  type SegmentData,
  type SerializeOptions,
  serializeSegments,
  type ValueData,
} from "./serialize.ts";

/** A party of UNB (S002 sender, S003 recipient). */
export interface InterchangeParty {
  readonly id: string;
  readonly qualifier?: string;
  readonly routingAddress?: string;
}

/** What the envelope of a built interchange says, from the settings of a flow. */
export interface EnvelopeSettings {
  /** S001: UNOA, UNOB, UNOC or UNOW, which is also the character set, and the version, 3 or 4. */
  readonly syntax: { readonly identifier: string; readonly version: 3 | 4 };
  readonly sender: InterchangeParty;
  readonly recipient: InterchangeParty;
  /** The interchange control reference (0020), repeated in UNZ. */
  readonly reference: string;
  /** When the interchange is prepared (S004), as `2030-10-15T08:30`. */
  readonly preparedAt: string;
  readonly applicationReference?: string;
  /** Asks the recipient for a CONTRL (0031 = 1). */
  readonly acknowledgementRequest?: boolean;
  /** Marks a test interchange (0035 = 1). */
  readonly test?: boolean;
  /** The service characters; default: those of the syntax version. */
  readonly separators?: Omit<Separators, "declared">;
  /** Write the UNA string. Default true. */
  readonly una?: boolean;
  /** CR and LF only, written after the UNA string and after each segment. Default none. */
  readonly lineBreak?: string;
}

/** One message to build: its identifier (UNH) and its document. */
export interface MessageToBuild {
  /** The message reference number (0062), repeated in UNT. */
  readonly reference: string;
  /** `ORDRSP`; version `D`, release `96A`, agency `UN`, association code such as `EAN005`. */
  readonly type: string;
  readonly version: string;
  readonly release: string;
  readonly agency: string;
  readonly associationCode?: string;
  /** The segments and groups, laid out as `readMessage` gives them. */
  readonly document: MessageDocument;
}

const ELEMENT_KEY = /^e([1-9][0-9]*)$/;
const COMPONENT_KEY = /^c([1-9][0-9]*)$/;
const PREPARED_AT = /^([0-9]{2})([0-9]{2})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2})$/;
/** Properties of a document that describe it and are not segments: what `readMessage` adds. */
const METADATA = new Set(["interchange", "message"]);

/** A plain object, as JSON gives: not an array, a Date or a Map. */
const isObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

/** A value of the document as text: a string, or a whole number written in digits. */
function textOf(value: unknown, path: string): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  throw new DocumentError("INVALID_VALUE", path, `expected text, not ${JSON.stringify(value)}`);
}

/** Up to the last value that is not empty, so that no separator trails. */
function trimmed<T>(values: T[], empty: (value: T) => boolean): T[] {
  let end = values.length;
  while (end > 0 && empty(values[end - 1] as T)) end--;
  return values.slice(0, end);
}

/** A number of the document, with a point, written with the decimal mark of the envelope. */
const withMark = (text: string, numeric: boolean | undefined, mark: string): string =>
  numeric && mark !== "." ? text.replace(".", mark) : text;

/** The components of one occurrence of an element; `[]` when it is empty. */
function writeRepetition(
  value: unknown,
  layout: ElementLayout,
  path: string,
  mark: string,
): ValueData[] {
  if (layout.components === 0) {
    const written = withMark(textOf(value, path), layout.numeric[0], mark);
    return written === "" ? [] : [written];
  }
  if (!isObject(value)) {
    throw new DocumentError(
      "INVALID_VALUE",
      path,
      `a composite is an object of components c1 to c${layout.components}`,
    );
  }
  const components: string[] = new Array(layout.components).fill("");
  for (const [key, component] of Object.entries(value)) {
    const index = Number(COMPONENT_KEY.exec(key)?.[1] ?? 0);
    if (index < 1 || index > layout.components) {
      throw new DocumentError(
        "UNKNOWN_PROPERTY",
        `${path}.${key}`,
        `the composite has components c1 to c${layout.components}`,
      );
    }
    components[index - 1] = withMark(
      textOf(component, `${path}.${key}`),
      layout.numeric[index - 1],
      mark,
    );
  }
  return trimmed(components, (c) => c === "");
}

function writeSegment(
  tag: string,
  value: unknown,
  layout: MessageLayout,
  path: string,
  mark: string,
): SegmentData {
  if (!isObject(value)) {
    throw new DocumentError("INVALID_VALUE", path, "a segment is an object of elements e1, e2...");
  }
  const positions = layout.elements(tag);
  if (positions === undefined) {
    throw new DocumentError("NO_REGISTRY", path, `the registry has no ${tag} segment`);
  }
  const elements: (ValueData[] | { repetitions: ValueData[][] })[] = positions.map(() => []);
  for (const [key, element] of Object.entries(value)) {
    const index = Number(ELEMENT_KEY.exec(key)?.[1] ?? 0);
    const position = positions[index - 1];
    const at = `${path}.${key}`;
    if (position === undefined) {
      throw new DocumentError(
        "UNKNOWN_PROPERTY",
        at,
        `${tag} has elements e1 to e${positions.length}`,
      );
    }
    if (Array.isArray(element)) {
      if (!position.repeats) {
        throw new DocumentError(
          "INVALID_VALUE",
          at,
          "this element does not repeat: give one value",
        );
      }
      // Empty occurrences are left out, as readMessage leaves them out.
      const repetitions = element
        .map((item, i) => writeRepetition(item, position, `${at}[${i}]`, mark))
        .filter((repetition) => repetition.length > 0);
      elements[index - 1] = repetitions.length <= 1 ? (repetitions[0] ?? []) : { repetitions };
    } else {
      elements[index - 1] = writeRepetition(element, position, at, mark);
    }
  }
  return { tag, elements: trimmed(elements, (e) => Array.isArray(e) && e.length === 0) };
}

/** The segments of `nodes` that `value` holds, in the order of the structure. */
function writeNodes(
  nodes: readonly NodeLayout[],
  value: Record<string, unknown>,
  layout: MessageLayout,
  path: string,
  allowed: ReadonlySet<string>,
  out: SegmentData[],
  mark: string,
): void {
  const keys = new Set(nodes.map((node) => node.key));
  for (const key of Object.keys(value)) {
    if (!keys.has(key) && !allowed.has(key)) {
      const where = path === "" ? key : `${path}.${key}`;
      throw new DocumentError("UNKNOWN_PROPERTY", where, "is not a segment or group at this place");
    }
  }
  for (const node of nodes) {
    const content = value[node.key];
    if (content === undefined) continue;
    const at = path === "" ? node.key : `${path}.${node.key}`;
    const items = Array.isArray(content) ? content : [content];
    items.forEach((item, i) => {
      const where = Array.isArray(content) ? `${at}[${i}]` : at;
      if (node.kind === "segment") {
        out.push(writeSegment(node.tag, item, layout, where, mark));
        return;
      }
      if (!isObject(item)) {
        throw new DocumentError("INVALID_VALUE", where, "a group occurrence is an object");
      }
      if (item[node.trigger] === undefined) {
        throw new DocumentError(
          "MISSING_TRIGGER",
          where,
          `a ${node.key} occurrence starts with its ${node.trigger} segment`,
        );
      }
      out.push(
        writeSegment(node.trigger, item[node.trigger], layout, `${where}.${node.trigger}`, mark),
      );
      writeNodes(node.nodes, item, layout, where, new Set([node.trigger]), out, mark);
    });
  }
}

/** S004 as the syntax version writes it: YYMMDD (version 3) or CCYYMMDD (version 4), and HHMM. */
function preparedAt(text: string, version: 3 | 4): [string, string] {
  const parts = PREPARED_AT.exec(text);
  if (parts === null) {
    throw new DocumentError(
      "INVALID_VALUE",
      "preparedAt",
      `expected a date and time such as 2030-10-15T08:30, not ${JSON.stringify(text)}`,
    );
  }
  const [, century, year, month, day, hour, minute] = parts as unknown as string[];
  const at = new Date(
    Date.UTC(
      Number(`${century}${year}`),
      Number(month) - 1,
      Number(day),
      Number(hour),
      Number(minute),
    ),
  );
  if (
    at.getUTCDate() !== Number(day) ||
    at.getUTCMonth() !== Number(month) - 1 ||
    at.getUTCHours() !== Number(hour) ||
    at.getUTCMinutes() !== Number(minute)
  ) {
    throw new DocumentError("INVALID_VALUE", "preparedAt", `${text} is not a date and time`);
  }
  return [`${version === 4 ? century : ""}${year}${month}${day}`, `${hour}${minute}`];
}

const SYNTAX_IDENTIFIERS: readonly string[] = ["UNOA", "UNOB", "UNOC", "UNOW"];

/** What the envelope must have for UNB and UNZ to say something. */
function checkEnvelope(envelope: EnvelopeSettings): void {
  const { identifier, version } = envelope.syntax;
  if (!SYNTAX_IDENTIFIERS.includes(identifier) || (version !== 3 && version !== 4)) {
    throw new DocumentError(
      "INVALID_VALUE",
      "syntax",
      `expected UNOA, UNOB, UNOC or UNOW and version 3 or 4, not ${identifier} ${version}`,
    );
  }
  for (const [path, value] of [
    ["reference", envelope.reference],
    ["sender.id", envelope.sender.id],
    ["recipient.id", envelope.recipient.id],
  ] as const) {
    if (typeof value !== "string" || value === "") {
      throw new DocumentError("INVALID_VALUE", path, "must not be empty");
    }
  }
}

const party = (p: InterchangeParty): string[] =>
  trimmed([p.id, p.qualifier ?? "", p.routingAddress ?? ""], (c) => c === "");

/** How the interchange of an envelope is written. */
const settingsOf = (envelope: EnvelopeSettings): InterchangeSettings => ({
  ...(envelope.separators === undefined ? {} : { separators: envelope.separators }),
  una: envelope.una ?? true,
  ...(envelope.lineBreak === undefined ? {} : { lineBreak: envelope.lineBreak }),
});

/**
 * An interchange of messages built from their documents, as the data that `serializeData` writes:
 * UNB from the envelope settings, then for each message UNH, its segments in the order of its
 * structure in the registry, and UNT with its count; then UNZ with the number of messages. What it
 * checks is the shape of each document (`DocumentError`); `validate` checks the result.
 */
export function buildInterchange(
  envelope: EnvelopeSettings,
  messages: readonly MessageToBuild[],
  registries: readonly RegistryView[],
): InterchangeData {
  return {
    segments: [...interchangeSegments(envelope, messages, registries)],
    ...settingsOf(envelope),
  };
}

/**
 * The bytes of {@link buildInterchange}, written message by message: the segments of one message
 * are in memory at a time, and the document of each is read once, when its turn comes. For an
 * interchange of many messages, whose segments as objects take some twenty times its size.
 */
export function writeInterchange(
  envelope: EnvelopeSettings,
  messages: readonly MessageToBuild[],
  registries: readonly RegistryView[],
  options: SerializeOptions = {},
): Uint8Array {
  return serializeSegments(
    settingsOf(envelope),
    interchangeSegments(envelope, messages, registries),
    options,
  );
}

/** The segments of an interchange, those of a message made when the one before it has been taken. */
function* interchangeSegments(
  envelope: EnvelopeSettings,
  messages: readonly MessageToBuild[],
  registries: readonly RegistryView[],
): Generator<SegmentData> {
  checkEnvelope(envelope);
  const [date, time] = preparedAt(envelope.preparedAt, envelope.syntax.version);
  const mark = String.fromCharCode(envelope.separators?.decimalMark ?? 0x2e);
  const unb = trimmed<ValueData | ValueData[]>(
    [
      [envelope.syntax.identifier, String(envelope.syntax.version)],
      party(envelope.sender),
      party(envelope.recipient),
      [date, time],
      envelope.reference,
      [],
      envelope.applicationReference ?? "",
      "",
      envelope.acknowledgementRequest ? "1" : "",
      [],
      envelope.test ? "1" : "",
    ],
    (e) => e === "" || (Array.isArray(e) && e.length === 0),
  );
  yield { tag: "UNB", elements: unb };
  for (const [i, message] of messages.entries()) {
    const where = messages.length === 1 ? "" : `messages[${i}]`;
    yield* messageSegments(message, where, registries, mark);
  }
  yield { tag: "UNZ", elements: [String(messages.length), envelope.reference] };
}

/** The segments of a message, from UNH to UNT. `where`: its place among several, for an error. */
function messageSegments(
  message: MessageToBuild,
  where: string,
  registries: readonly RegistryView[],
  mark: string,
): SegmentData[] {
  try {
    const { type, version, release, agency, associationCode, reference, document } = message;
    const layout = layoutFor(registries, type, agency, version, release);
    if (!isObject(document)) {
      throw new DocumentError("INVALID_VALUE", "", "a message document is an object");
    }
    const identifier = [type, version, release, agency];
    if (associationCode !== undefined) identifier.push(associationCode);
    const segments: SegmentData[] = [{ tag: "UNH", elements: [reference, identifier] }];
    writeNodes(layout.nodes, document, layout, "", METADATA, segments, mark);
    if (reference === "") {
      throw new DocumentError("INVALID_VALUE", "reference", "a message needs a reference");
    }
    segments.push({ tag: "UNT", elements: [String(segments.length + 1), reference] });
    return segments;
  } catch (error) {
    if (!(error instanceof DocumentError) || where === "") throw error;
    throw new DocumentError(
      error.code,
      error.path === "" ? where : `${where}.${error.path}`,
      error.message.slice(error.path === "" ? 0 : error.path.length + 2),
    );
  }
}
