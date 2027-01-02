import { useBlocker } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { canonical } from "./changes.ts";
import { useI18n } from "./i18n/i18n.tsx";

/** The question to ask before the unsaved changes of the page are lost; none without changes. */
let question: string | undefined;

/**
 * Whether the page may be replaced: always without unsaved changes, else when the person agrees,
 * who is not asked twice when what they agreed to also changes the address.
 */
export function mayDiscard(): boolean {
  if (question !== undefined && !globalThis.confirm(question)) return false;
  question = undefined;
  return true;
}

/** The same function at each render: the router registers the blocker again when it changes. */
const leavesChanges = ({
  current,
  next,
}: {
  readonly current: { readonly pathname: string; readonly search: unknown };
  readonly next: { readonly pathname: string; readonly search: unknown };
}): boolean =>
  // The address may hold what the page shows, such as the environment of the alert settings.
  (current.pathname !== next.pathname || canonical(current.search) !== canonical(next.search)) &&
  !mayDiscard();

/**
 * Asks `text` before the changes of this page are lost (#591): on a link or the history of the
 * browser, on closing or reloading the tab (in the browser's own words), and wherever the console
 * calls {@link mayDiscard}, such as the sign-out. Pass undefined when nothing would be lost.
 */
export function useUnsavedGuard(text: string | undefined): void {
  useEffect(() => {
    question = text;
    return () => {
      question = undefined;
    };
  }, [text]);
  useBlocker({
    disabled: text === undefined,
    enableBeforeUnload: text !== undefined,
    shouldBlockFn: leavesChanges,
  });
}

/**
 * The same for a form: `held` is all it holds, compared with what it held when it opened. A form
 * that stays after it is saved says what was, with the function it gets.
 */
export function useFormGuard(held: unknown): (saved: unknown) => void {
  const { t } = useI18n();
  const now = canonical(held);
  const [kept, setKept] = useState(now);
  useUnsavedGuard(now === kept ? undefined : t("form.discard"));
  return (saved) => setKept(canonical(saved));
}
