import {
  type ButtonHTMLAttributes,
  type MouseEvent,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

/*
 * Where the focus goes when what has it leaves the page (#593, WCAG 2.4.3). The browser would give
 * it to the document: a screen reader says nothing then, and the keyboard starts again from the
 * top. An action that removes its own button says where to go instead.
 */

/** A heading, or another element given `tabIndex={-1}`, that takes the focus when it appears. */
export function useFocusOnOpen<T extends HTMLElement>(): RefObject<T | null> {
  const ref = useRef<T>(null);
  useEffect(() => {
    ref.current?.focus();
  }, []);
  return ref;
}

/**
 * Moves the focus to the first of these ids that is in the page, once it is rendered: a button that
 * was replaced by its form is back by then, and a row that was filtered out is not.
 */
export function useFocusNext(): (...ids: string[]) => void {
  const [next, setNext] = useState<readonly string[]>([]);
  useEffect(() => {
    for (const id of next) {
      const element = document.getElementById(id);
      if (element === null) continue;
      element.focus();
      return;
    }
  }, [next]);
  return useCallback((...ids) => setNext(ids), []);
}

/**
 * A button that ignores the clicks made while its action runs. It is not `disabled` then: the
 * browser takes the focus from a disabled button, and an answer that leaves the page as it is, such
 * as a refusal, would leave the person nowhere.
 */
export function BusyButton({
  busy,
  type = "button",
  onClick,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { busy: boolean }) {
  return (
    <button
      {...props}
      type={type}
      aria-disabled={busy || undefined}
      onClick={(event: MouseEvent<HTMLButtonElement>) => {
        // For a button that submits its form too: Enter in a field clicks it.
        if (busy) event.preventDefault();
        else onClick?.(event);
      }}
    />
  );
}
