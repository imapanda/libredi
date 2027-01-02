import { useBlocker } from "@tanstack/react-router";
import { useEffect } from "react";

/** The question to ask before the unsaved changes of the page are lost; none without changes. */
let question: string | undefined;

/** Whether the page may be replaced: always without unsaved changes, else when the person agrees. */
export const mayDiscard = (): boolean => question === undefined || globalThis.confirm(question);

/** The same function at each render: the router registers the blocker again when it changes. */
const leavesChanges = ({
  current,
  next,
}: {
  readonly current: { readonly pathname: string };
  readonly next: { readonly pathname: string };
}): boolean => current.pathname !== next.pathname && !mayDiscard();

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
