import { ApiError } from "@libredi/api-client";
import { useEffect, useRef, useState } from "react";
import { rebased } from "./changes.ts";
import { useI18n } from "./i18n/i18n.tsx";

/*
 * Two people on one form (#687). A save says which state it was made from, and the api refuses it
 * when someone changed it since (409 CHANGED_SINCE_READ). The form then takes what there is now in
 * the fields the person did not touch, keeps the others as they typed them, and says both: a second
 * save is made knowingly, and nothing is typed twice.
 */

export interface ChangedSince<H extends object> {
  /** The fields someone else changed. */
  readonly theirs: readonly (keyof H & string)[];
  /** Those of them that the person changed too. */
  readonly both: readonly (keyof H & string)[];
  /** What the form would hold for the record as it is now. */
  readonly now: H;
}

/** The record a form was opened with, until a save finds that there is a newer one. */
export function useRecord<R, H extends object>(
  opened: R,
  {
    held,
    heldOf,
    read,
    take,
  }: {
    /** What the form holds. */
    readonly held: H;
    /** What the form holds for a record. */
    readonly heldOf: (record: R) => H;
    /** The record as it is now; undefined when it is no longer there. */
    readonly read: () => Promise<R | undefined>;
    /** Puts this in the form. */
    readonly take: (held: H) => void;
  },
) {
  const [record, setRecord] = useState(opened);
  // What is typed while the record is read again counts too: the last there is, not what was sent.
  const latest = useRef(held);
  useEffect(() => {
    latest.current = held;
  });
  const [changed, setChanged] = useState<ChangedSince<H> | undefined>();
  return {
    record,
    changed,
    /** For the `onError` of the save. */
    onRefused: async (error: unknown) => {
      setChanged(undefined);
      if (!(error instanceof ApiError) || error.problem?.code !== "CHANGED_SINCE_READ") return;
      // Without an answer, the refusal of the api is shown, which says to read again.
      const now = await read().catch(() => undefined);
      if (now === undefined) return;
      const next = rebased(latest.current, heldOf(record), heldOf(now));
      setRecord(now);
      take(next.held);
      setChanged({ theirs: next.theirs, both: next.both, now: heldOf(now) });
    },
    /** For a form that stays once it is saved. */
    onSaved: (saved: R) => {
      setRecord(saved);
      setChanged(undefined);
    },
  };
}

/** What someone else changed meanwhile, and what both did. */
export function ChangedSinceNotice<H extends object>({
  changed,
  labelOf,
  textOf,
}: {
  changed: ChangedSince<H>;
  labelOf: (field: keyof H & string) => string;
  /** The value of a field, as the form shows it. */
  textOf: (field: keyof H & string, held: H) => string;
}) {
  const { t, language } = useI18n();
  const all = new Intl.ListFormat(language, { type: "conjunction" });
  const fields = all.format([...new Set(changed.theirs.map(labelOf))]);
  return (
    <div role="alert">
      <p>{changed.theirs.length === 0 ? t("changed.elsewhere") : t("changed.since", { fields })}</p>
      {changed.both.length > 0 && (
        <>
          <p>{t("changed.both")}</p>
          <ul>
            {changed.both.map((field) => (
              <li key={field}>
                {t("changed.now", { field: labelOf(field) })}{" "}
                <code>{textOf(field, changed.now)}</code>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
