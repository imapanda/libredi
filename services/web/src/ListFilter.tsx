import { type ReactNode, useDeferredValue, useId, useMemo, useState } from "react";
import { useFocusNext } from "./focus.tsx";
import { useI18n } from "./i18n/i18n.tsx";

/*
 * Finding one line of a long list: the partners, the endpoints and the flows of an environment come
 * whole from the api, and an installation may have hundreds of partners with several flows each. The
 * filter looks in what was loaded, and the page draws a hundred lines at a time.
 */

/** A list that fits a screen needs no filter. */
const FILTERED_FROM = 10;
export const LINES = 100;

/** Without case nor accents, as a person types a name in a hurry. */
const folded = (text: string): string => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** The items whose text has every word asked for, in the order they have. */
export function filterItems<T>(
  items: readonly T[],
  asked: string,
  textOf: (item: T) => string,
): readonly T[] {
  const words = folded(asked)
    .split(/\s+/)
    .filter((word) => word !== "");
  if (words.length === 0) return items;
  return items.filter((item) => {
    const text = folded(textOf(item));
    return words.every((word) => text.includes(word));
  });
}

/**
 * What a page shows of a list: the field that filters it, with how many lines are left, the lines to
 * draw, and the button for the next ones. `textOf` is what the filter looks in: keep it stable
 * (useCallback), since a list is searched again when it changes.
 */
export function useListFilter<T>(
  items: readonly T[] | undefined,
  textOf: (item: T) => string,
): {
  readonly lines: readonly T[];
  readonly filter: ReactNode;
  readonly more: ReactNode;
  /** Takes the focus when the line that had it is no longer drawn. */
  readonly countId: string;
} {
  const { t } = useI18n();
  const id = useId();
  const focusNext = useFocusNext();
  const [asked, setAsked] = useState("");
  const [drawn, setDrawn] = useState(LINES);
  // The field answers each key at once, whatever the time a long list takes.
  const deferred = useDeferredValue(asked);
  const found = useMemo(
    () => filterItems(items ?? [], deferred, textOf),
    [items, deferred, textOf],
  );
  const count = items?.length ?? 0;
  const lines = found.slice(0, drawn);
  const countId = `${id}-count`;
  return {
    lines,
    countId,
    filter: (count > FILTERED_FROM || asked !== "") && (
      <search className="list-filter">
        <label htmlFor={`${id}-filter`}>{t("list.filter")}</label>
        <input
          id={`${id}-filter`}
          type="search"
          maxLength={200}
          value={asked}
          onChange={(event) => {
            setAsked(event.target.value);
            setDrawn(LINES);
          }}
        />
        <p role="status" id={countId} tabIndex={-1}>
          {t("list.count", { shown: lines.length, found: found.length, count })}
        </p>
      </search>
    ),
    more: found.length > lines.length && (
      <button
        type="button"
        onClick={() => {
          setDrawn(drawn + LINES);
          // With the last lines, the button goes: the focus goes to the count.
          if (found.length <= drawn + LINES) focusNext(countId);
        }}
      >
        {t("messages.loadMore")}
      </button>
    ),
  };
}
