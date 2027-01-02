/*
 * Interchanges written at random for the StAEDI oracle: any service characters, versions 1 to 4, the
 * sets that StAEDI knows, groups, values full of the characters that need a release character, and in
 * a third of them one fault of the envelope. They are written here a byte at a time, without the
 * serializer, so that what each was meant to say is known without asking the engine. The same seed
 * gives the same files. Nothing in them comes from a directory: the segments only look like some.
 */

/** A data element: a value, a composite, or the repetitions of one. */
export type Written = string | readonly string[] | { readonly repetitions: readonly string[][] };

export interface Generated {
  readonly name: string;
  readonly bytes: Uint8Array;
  /** What it says, segment by segment. */
  readonly segments: readonly { readonly tag: string; readonly elements: readonly Written[] }[];
  /** The fault of its envelope; null for none. */
  readonly fault: Fault | null;
}

const FAULTS = [
  "count of UNT",
  "reference of UNT",
  "no UNT",
  "count of UNE",
  "reference of UNE",
  "no UNE",
  "count of UNZ",
  "reference of UNZ",
  "no UNZ",
] as const;
export type Fault = (typeof FAULTS)[number];

const SETS: Readonly<Record<string, string>> = {
  UNOA: "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 .,-()/='!\"%&*;<>",
  UNOB: "ABCXYZabcxyz0123456789 .,-()/='!\"%&*;<>",
  UNOC: "ABCabc019 .,-()/=éàüçÑß£§°",
};
const NAMES = "ABCDEF0123456789";
const TAGS = ["BGM", "DTM", "NAD", "LIN", "QTY", "FTX", "RFF", "ZZ1"];
const PUNCTUATION = [..."!\"#$%&()*;<=>@[]^_`{|}~:+?'/-"];

/** Mulberry32: a small generator that gives the same numbers on every machine. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The interchange of a seed. */
export function generated(seed: number): Generated {
  const next = random(seed);
  const int = (from: number, to: number) => from + Math.floor(next() * (to - from + 1));
  const pick = <T>(list: readonly T[]): T => list[int(0, list.length - 1)] as T;
  const chance = (part: number) => next() < part;
  const text = (characters: string, most: number) =>
    Array.from({ length: int(1, most) }, () => pick([...characters])).join("");

  const version = pick(["1", "2", "3", "3", "3", "4", "4"]);
  const set = pick(Object.keys(SETS));
  const date = version === "4" ? "20301015" : "301015";
  const lineBreak = pick(["", "", "\n", "\r\n"]);

  // The service characters: the usual ones, or any six of them.
  let [component, element, release, terminator, repetition] = [":", "+", "?", "'", "*"];
  let decimalMark = ".";
  let una = chance(0.3);
  if (chance(0.5)) {
    const left = [...PUNCTUATION];
    const take = () => left.splice(int(0, left.length - 1), 1)[0] as string;
    [component, element, release, terminator, repetition] = [
      take(),
      take(),
      take(),
      take(),
      take(),
    ];
    decimalMark = pick([".", ","]);
    una = true;
  }
  const repeats = version === "4";
  const service = [component, element, release, terminator, ...(repeats ? [repetition] : [])];
  const released = (value: string) =>
    [...value].map((char) => (service.includes(char) ? release + char : char)).join("");

  const segments: { tag: string; elements: Written[] }[] = [];
  let written = una
    ? `UNA${component}${element}${decimalMark}${release}${repeats ? repetition : " "}${terminator}${lineBreak}`
    : "";
  const composite = (values: readonly string[]) => values.map(released).join(component);
  const put = (tag: string, ...elements: Written[]) => {
    const data = elements.map((one) =>
      typeof one === "string"
        ? released(one)
        : "repetitions" in one
          ? one.repetitions.map(composite).join(repetition)
          : composite(one),
    );
    written += [tag, ...data].join(element) + terminator + lineBreak;
    segments.push({ tag, elements });
  };

  const value = () => text(SETS[set] as string, 12).trim() || "X";
  const values = () => Array.from({ length: int(1, 4) }, () => (chance(0.2) ? "" : value()));
  const data = (): Written => {
    if (chance(0.15)) return "";
    return repeats && chance(0.15) ? { repetitions: [values(), values()] } : values();
  };

  const grouped = chance(0.25);
  const groups = grouped ? int(1, 3) : 1;
  const fault = chance(1 / 3)
    ? pick(FAULTS.filter((one) => grouped || !one.endsWith("UNE")))
    : null;
  const reference = text(NAMES, 10);
  let units = 0;
  put(
    "UNB",
    [set, version],
    [text(NAMES, 10), "14"],
    [text(NAMES, 10), "14"],
    [date, "0830"],
    reference,
  );
  for (let g = 1; g <= groups; g++) {
    if (grouped) {
      const parties = [
        [text(NAMES, 10), "14"],
        [text(NAMES, 10), "14"],
      ] as const;
      put("UNG", "ORDERS", ...parties, [date, "0830"], `G${g}`, "UN", ["D", "96A"]);
      units++;
    }
    const messages = int(1, 3);
    for (let m = 1; m <= messages; m++) {
      const wrong = g === 1 && m === 1 ? fault : null;
      const body = int(1, 8);
      put("UNH", `${g}${m}`, ["ORDERS", "D", "96A", "UN"]);
      for (let i = 0; i < body; i++) put(pick(TAGS), ...Array.from({ length: int(1, 5) }, data));
      if (wrong !== "no UNT") {
        const count = body + (wrong === "count of UNT" ? 3 : 2);
        put("UNT", String(count), wrong === "reference of UNT" ? "ZZ" : `${g}${m}`);
      }
      if (!grouped) units++;
    }
    const wrong = g === 1 ? fault : null;
    if (grouped && wrong !== "no UNE") {
      const count = messages + (wrong === "count of UNE" ? 1 : 0);
      put("UNE", String(count), wrong === "reference of UNE" ? "ZZ" : `G${g}`);
    }
  }
  if (fault !== "no UNZ") {
    const count = units + (fault === "count of UNZ" ? 1 : 0);
    put("UNZ", String(count), fault === "reference of UNZ" ? "ZZ" : reference);
  }
  return {
    name: `generated-${seed}`,
    bytes: new Uint8Array(Buffer.from(written, "latin1")),
    segments,
    fault,
  };
}
