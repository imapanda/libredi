import { elementName } from "./delimiters.ts";
import { type IssueDraft, shown } from "./issues.ts";
import type { NodeDef, StructureDef, TransactionSetDef } from "./schema.ts";
import type { Segment } from "./segments.ts";

/*
 * The segments of a transaction set against the structure of its schema: in what order segments and
 * loops come, which are required, and how often each may occur. Counts are per occurrence of the loop
 * around them.
 *
 * One segment alone tells where it belongs, and nothing is read ahead. Its place is the first node that
 * it fits and that has room left: in the loop it follows, from the node that loop is at, then in each
 * loop around it. Going there ends the loops in between and passes over nodes, whose required ones are
 * then missing. Only when every node it fits is full is it one too many, in the innermost of them.
 *
 * So a fault is found in every list of segments that the structure does not allow. In one that it allows,
 * none is found when each tag has one place; when a tag has several, the place taken can turn out to be the
 * wrong one further on, and the contract says how to write such a structure.
 *
 * A segment that fits nowhere is out of order when the structure has it somewhere, unknown otherwise, and it is
 * left out of the count, so that a stray segment is one issue. (Two that changed places are two: one is missing
 * where it was to be, and out of order where it is.)
 */

interface Level {
  readonly structure: StructureDef;
  /** The loop this is an occurrence of; null for the transaction set. */
  readonly loop: string | null;
  /** The node the next segment is expected at, or after. */
  at: number;
  readonly counts: number[];
}

/** A node of a level, by their indexes. */
interface Place {
  readonly depth: number;
  readonly index: number;
}

/** Where a segment went. */
export interface Placed {
  readonly node: NodeDef;
  readonly depth: number;
}

/** What the checker of a transaction set reports, without the place, which it does not know. */
export type Report = (draft: Omit<IssueDraft, "offset" | "segment" | "tag">) => void;

const MAX_LISTED = 6;
/** Most nodes looked at for the message of a segment that has no place: a file can hold a million of them. */
const MAX_SCANNED = 50;

const open = (structure: StructureDef, loop: string | null): Level => ({
  structure,
  loop,
  at: 0,
  counts: new Array<number>(structure.nodes.length).fill(0),
});

/** How a message names a node: "QPT", or "QPT (loop party)". */
const named = (node: NodeDef): string =>
  node.loop === null ? node.tag : `${node.tag} (loop ${node.loop})`;

const times = (count: number): string => (count === 1 ? "1 occurrence" : `${count} occurrences`);

export class StructureChecker {
  readonly #definition: TransactionSetDef;
  readonly #levels: Level[];

  constructor(definition: TransactionSetDef) {
    this.#definition = definition;
    this.#levels = [open(definition.structure, null)];
  }

  /** The place the last segment took: its node, and how many loops were open around it. */
  #last: Placed | null = null;

  get last(): Placed | null {
    return this.#last;
  }

  /** The loop that the last segment was in, or null when it was in none. */
  get loop(): string | null {
    return (this.#levels[this.#levels.length - 1] as Level).loop;
  }

  /** The next segment, ST and SE left out. False when the structure has no place for it. */
  feed(segment: Segment, report: Report): boolean {
    const { tag } = segment;
    const place = this.#place(segment);
    this.#last = null;
    if (place !== null) {
      this.#enter(place, tag, report);
      return true;
    }
    if (this.#definition.segments.has(tag)) {
      const refusal = this.#refusedValue(segment);
      const allowed = this.#allowed();
      report({
        code: "SEGMENT_OUT_OF_ORDER",
        expected: allowed,
        found: tag,
        ...(refusal !== null
          ? { element: refusal.element, message: refusal.message }
          : allowed === null
            ? {
                message: `The ${tag} segment is out of order: nothing more can come at this point of the transaction set.`,
              }
            : {}),
      });
    } else {
      report({ code: "UNKNOWN_SEGMENT", found: tag });
    }
    return false;
  }

  /** Where a segment goes: the first place with room from the inside out, or the first that is full. */
  #place(segment: Segment): Place | null {
    let full: Place | null = null;
    const values = new Values(segment);
    for (let depth = this.#levels.length - 1; depth >= 0; depth--) {
      const { structure, at, counts } = this.#levels[depth] as Level;
      for (const index of structure.byTag.get(segment.tag) ?? []) {
        const node = structure.nodes[index] as NodeDef;
        if (index < at || !values.fits(node)) {
          continue;
        }
        if ((counts[index] as number) < node.max) {
          return { depth, index };
        }
        full ??= { depth, index };
      }
    }
    return full;
  }

  /**
   * For a segment that could come here if its value was another: which element, and what it may be. Without this
   * the message would say that the segment is out of order, and that it can come.
   */
  #refusedValue(segment: Segment): { readonly element: number; readonly message: string } | null {
    const values = new Set<string>();
    let element = 0;
    scan: for (const { structure, at, counts } of this.#levels) {
      for (const index of structure.byTag.get(segment.tag) ?? []) {
        const { when, max } = structure.nodes[index] as NodeDef;
        if (when !== null && index >= at && (counts[index] as number) < max) {
          element = when.element;
          for (const value of when.is) {
            values.add(value);
            if (values.size > MAX_LISTED) {
              break scan;
            }
          }
        }
      }
    }
    if (values.size === 0) {
      return null;
    }
    const listed = [...values].slice(0, MAX_LISTED).join(", ");
    return {
      element,
      message: `The ${segment.tag} segment has no place here with ${shown(segment.text(element) ?? "nothing")} in ${elementName(segment.tag, element)}: the places it could take ask for ${listed}${values.size > MAX_LISTED ? "..." : ""}.`,
    };
  }

  /** The segment is at `place`: everything before it is over. */
  #enter({ depth, index }: Place, tag: string, report: Report): void {
    this.#closeTo(depth, tag, report);
    const level = this.#levels[depth] as Level;
    this.#skipTo(level, index, tag, report);
    const node = level.structure.nodes[index] as NodeDef;
    this.#last = { node, depth };
    level.at = index;
    const seen = (level.counts[index] as number) + 1;
    level.counts[index] = seen;
    if (seen === node.max + 1) {
      report({
        code: "TOO_MANY_REPETITIONS",
        expected: times(node.max),
        found: times(seen),
        name: named(node),
        ...(node.loop === null ? {} : { loop: node.loop }),
      });
    }
    if (node.loop !== null) {
      this.#levels.push(open(node.inside, node.loop));
    }
  }

  /** The transaction set ends, at `tag`: SE, or the segment that cuts it short; null at the end of the file. */
  end(tag: string | null, report: Report): void {
    this.#closeTo(-1, tag, report);
  }

  /** Ends the loops deeper than `depth`, saying what each still needed. */
  #closeTo(depth: number, before: string | null, report: Report): void {
    while (this.#levels.length - 1 > depth) {
      const level = this.#levels[this.#levels.length - 1] as Level;
      this.#skipTo(level, level.structure.nodes.length, before, report);
      this.#levels.pop();
    }
  }

  /** The nodes up to `to` are passed: the required ones that never came are missing. */
  #skipTo(level: Level, to: number, before: string | null, report: Report): void {
    for (let i = level.at; i < to; i++) {
      const node = level.structure.nodes[i] as NodeDef;
      if (node.required && level.counts[i] === 0) {
        report({
          code: "MISSING_MANDATORY_SEGMENT",
          expected: named(node),
          found: before,
          missing: { tag: node.tag, loop: node.loop ?? level.loop },
          ...(before === null
            ? { message: `The required ${named(node)} segment is missing at the end.` }
            : {}),
        });
      }
    }
  }

  /**
   * What could come here, for a message: the nodes ahead, up to the first required one that has not
   * come, then those of the loops around. "QTX, QPT (loop party) or QTL".
   */
  #allowed(): string | null {
    const names: string[] = [];
    let scanned = 0;
    scan: for (let depth = this.#levels.length - 1; depth >= 0; depth--) {
      const level = this.#levels[depth] as Level;
      for (let i = level.at; i < level.structure.nodes.length; i++) {
        const node = level.structure.nodes[i] as NodeDef;
        const count = level.counts[i] as number;
        if (count < node.max && !names.includes(named(node))) {
          names.push(named(node));
        }
        scanned++;
        if (
          names.length === MAX_LISTED ||
          scanned === MAX_SCANNED ||
          (node.required && count === 0)
        ) {
          break scan;
        }
      }
    }
    const last = names.pop();
    return last === undefined ? null : names.length === 0 ? last : `${names.join(", ")} or ${last}`;
  }
}

/** The values of a segment that a `when` asks for, each read once however many places ask for it. */
class Values {
  readonly #segment: Segment;
  readonly #read = new Map<number, string>();

  constructor(segment: Segment) {
    this.#segment = segment;
  }

  fits({ when }: NodeDef): boolean {
    if (when === null) {
      return true;
    }
    let value = this.#read.get(when.element);
    if (value === undefined) {
      value = this.#segment.text(when.element) ?? "";
      this.#read.set(when.element, value);
    }
    return when.is.has(value);
  }
}
