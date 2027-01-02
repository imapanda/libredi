import { checkElements } from "./elements.ts";
import type { EnvelopeListener, IssueSink } from "./envelope.ts";
import { type IssueDraft, shown } from "./issues.ts";
import { findTransactionSet, type TransactionSetDef, type X12Schema } from "./schema.ts";
import type { Segment } from "./segments.ts";
import { StructureChecker } from "./structure.ts";

/**
 * Checks what is between each ST and its SE against the schema that describes it: the structure, and the
 * elements of every segment that has a place in it. It listens to the envelope checker, and holds the state
 * of one transaction set.
 */
export class TransactionSetChecker implements EnvelopeListener {
  readonly #schemas: readonly X12Schema[];
  readonly #sink: IssueSink;
  readonly #onChecked: () => void;
  #definition: TransactionSetDef | null = null;
  #structure: StructureChecker | null = null;
  /** The last segment seen, after which comes what is missing at the end of the file. */
  #last: Segment | null = null;

  /** `onChecked` is called for each transaction set that a schema describes, when it opens. */
  constructor(schemas: readonly X12Schema[], sink: IssueSink, onChecked: () => void) {
    this.#schemas = schemas;
    this.#sink = sink;
    this.#onChecked = onChecked;
  }

  openSet(st: Segment, gs: Segment | null): void {
    const type = st.element(1)?.text() ?? "";
    const version = gs?.element(8)?.text() ?? "";
    const definition = findTransactionSet(this.#schemas, version, type);
    this.#last = st;
    this.#definition = definition ?? null;
    this.#structure = definition === undefined ? null : new StructureChecker(definition);
    if (definition === undefined) {
      if (type !== "" && version !== "") {
        // One that is missing is an issue of the envelope.
        const found = `${shown(type)} in the version ${shown(version)}`;
        this.#report(st, { code: "TRANSACTION_SET_NOT_CHECKED", element: 1, found });
      }
      return;
    }
    this.#onChecked();
    const group = gs?.element(1)?.text() ?? "";
    if (definition.group !== null && group !== "" && group !== definition.group) {
      this.#report(st, {
        code: "WRONG_GROUP",
        element: 1,
        name: definition.type,
        expected: definition.group,
        found: shown(group),
      });
    }
  }

  data(segment: Segment): void {
    this.#last = segment;
    const structure = this.#structure;
    if (structure === null) {
      return;
    }
    const hasPlace = structure.feed(segment, (draft) =>
      this.#report(segment, { loop: structure.loop, ...draft }),
    );
    const definition = this.#definition?.segments.get(segment.tag);
    // The values of a segment that is out of place may be right for another place: one issue is enough.
    if (hasPlace && definition !== undefined) {
      checkElements(segment, definition, (draft) =>
        this.#report(segment, { loop: structure.loop, ...draft }),
      );
    }
  }

  closeSet(_se: Segment | null, next: Segment | null): void {
    const last = this.#last as Segment;
    this.#structure?.end(next?.tag ?? null, (draft) => {
      if (next === null) {
        this.#sink.add(
          { ...draft, segment: last.number + 1, tag: null, offset: last.end },
          last.interchange,
        );
      } else {
        this.#report(next, draft);
      }
    });
    this.#structure = null;
    this.#definition = null;
  }

  #report(
    segment: Segment,
    draft: Omit<IssueDraft, "segment" | "tag" | "offset"> & { offset?: number },
  ): void {
    this.#sink.add(
      {
        ...draft,
        segment: segment.number,
        tag: segment.tag,
        offset: draft.offset ?? segment.element(draft.element ?? 0)?.start ?? segment.start,
      },
      segment.interchange,
    );
  }
}
