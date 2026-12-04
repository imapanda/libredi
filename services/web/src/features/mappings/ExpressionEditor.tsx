import {
  type KeyboardEvent,
  type ReactNode,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { type Suggestion, written } from "./completion.ts";
import { checkExpression, lineAndColumn } from "./document.ts";
import { highlight } from "./highlight.ts";
import { useMappingsText } from "./messages.ts";

/**
 * A JSONata expression, edited in a native text area so that the keyboard, selection, undo and
 * screen readers work as everywhere else. A coloured copy of the text sits behind it, hidden from
 * assistive technologies, with the character where the expression fails marked. The error is
 * also written out under the field, with its line and column.
 *
 * With `complete`, it is also a text box with a list of suggestions (`aria-autocomplete`): the
 * names of the input that can come next are offered under it as a path is typed, or on Ctrl+Space;
 * the arrows choose one, Enter or Tab inserts it, Escape closes the list. The keys keep their usual
 * meaning when it is closed. Not a combobox: that role is a single-line field, and a text area may
 * have no other role than its own; a live region says how many names are offered.
 */
export function ExpressionEditor({
  label,
  value,
  onChange,
  complete,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  /** The names to offer at a place of the text; see {@link suggest}. */
  complete?: (text: string, caret: number, explicit: boolean) => Suggestion | undefined;
}) {
  const mt = useMappingsText();
  const id = useId();
  const layer = useRef<HTMLPreElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const [offer, setOffer] = useState<Suggestion>();
  const [active, setActive] = useState(0);
  // Where the caret goes after a name is inserted, once the new text is rendered.
  const caret = useRef<number>(undefined);
  useLayoutEffect(() => {
    if (caret.current === undefined || input.current === null) return;
    input.current.setSelectionRange(caret.current, caret.current);
    caret.current = undefined;
  });
  const listId = `${id}-names`;
  // The chosen name stays in view as the arrows move through a long list.
  useLayoutEffect(() => {
    if (offer !== undefined)
      document.getElementById(`${listId}-${active}`)?.scrollIntoView?.({ block: "nearest" });
  }, [offer, active, listId]);

  const ask = (text: string, at: number, explicit: boolean) => {
    const next = complete?.(text, at, explicit);
    setOffer(next);
    setActive(0);
  };
  const insert = (name: string) => {
    if (offer === undefined) return;
    const text = written(name);
    caret.current = offer.from + text.length;
    onChange(value.slice(0, offer.from) + text + value.slice(offer.to));
    setOffer(undefined);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (complete === undefined) return;
    if (event.key === " " && event.ctrlKey) {
      event.preventDefault();
      ask(value, event.currentTarget.selectionStart, true);
      return;
    }
    if (offer === undefined) return;
    const count = offer.options.length;
    if (event.key === "ArrowDown") setActive((active + 1) % count);
    else if (event.key === "ArrowUp") setActive((active - 1 + count) % count);
    else if (event.key === "Home" && event.ctrlKey) setActive(0);
    else if (event.key === "Enter" || event.key === "Tab") insert(offer.options[active] as string);
    else if (event.key === "Escape") setOffer(undefined);
    else return;
    event.preventDefault();
  };
  const problem = useMemo(() => checkExpression(value), [value]);
  const at =
    problem?.position === null || problem === null
      ? undefined
      : Math.max(0, Math.min(problem.position - 1, value.length));

  const coloured = useMemo(() => {
    const nodes: ReactNode[] = [];
    let offset = 0;
    for (const [index, token] of highlight(value).entries()) {
      const start = offset;
      offset += token.text.length;
      if (at !== undefined && at >= start && at < offset) {
        const cut = at - start;
        nodes.push(
          <span key={index} className={`token-${token.kind}`}>
            {token.text.slice(0, cut)}
            <mark className="expression-error">{token.text.slice(cut, cut + 1)}</mark>
            {token.text.slice(cut + 1)}
          </span>,
        );
      } else {
        nodes.push(
          <span key={index} className={`token-${token.kind}`}>
            {token.text}
          </span>,
        );
      }
    }
    // At the end of the text: a space to carry the mark, and a last line that keeps its height.
    if (at !== undefined && at >= value.length) {
      nodes.push(
        <mark key="end" className="expression-error">
          {" "}
        </mark>,
      );
    }
    nodes.push("\n");
    return nodes;
  }, [value, at]);

  const where = problem?.position == null ? undefined : lineAndColumn(value, problem.position - 1);
  return (
    <div className="expression-field">
      <label htmlFor={`${id}-input`}>{label}</label>
      <div className="expression-editor">
        <pre ref={layer} className="expression-layer" aria-hidden="true">
          {coloured}
        </pre>
        <textarea
          ref={input}
          id={`${id}-input`}
          className="expression-input"
          {...(complete === undefined
            ? {}
            : {
                "aria-autocomplete": "list" as const,
                "aria-controls": listId,
                ...(offer === undefined ? {} : { "aria-activedescendant": `${listId}-${active}` }),
              })}
          value={value}
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
          rows={Math.min(12, Math.max(2, value.split("\n").length + 1))}
          aria-invalid={problem === null ? "false" : "true"}
          aria-describedby={complete === undefined ? `${id}-status` : `${id}-status ${id}-keys`}
          onChange={(event) => {
            onChange(event.target.value);
            ask(event.target.value, event.target.selectionStart, false);
          }}
          onKeyDown={onKeyDown}
          onBlur={() => setOffer(undefined)}
          onScroll={(event) => {
            if (layer.current) {
              layer.current.scrollTop = event.currentTarget.scrollTop;
              layer.current.scrollLeft = event.currentTarget.scrollLeft;
            }
          }}
        />
      </div>
      {complete !== undefined && (
        <>
          <div
            id={listId}
            role="listbox"
            aria-label={mt("mappings.complete.label")}
            className="completion"
            hidden={offer === undefined}
          >
            {offer?.options.map((name, index) => (
              <div
                key={name}
                id={`${listId}-${index}`}
                role="option"
                tabIndex={-1}
                aria-selected={index === active}
                // The text area keeps the focus: a click chooses without leaving it.
                onMouseDown={(event) => {
                  event.preventDefault();
                  insert(name);
                }}
              >
                {name}
              </div>
            ))}
          </div>
          <p id={`${id}-keys`} className="hint">
            {mt("mappings.complete.keys")}
          </p>
          <p className="visually-hidden" aria-live="polite">
            {offer === undefined
              ? ""
              : mt("mappings.complete.count", { count: String(offer.options.length) })}
          </p>
        </>
      )}
      <p id={`${id}-status`} className={problem === null ? "hint" : "field-error"} role="status">
        {problem === null
          ? mt("mappings.editor.ok")
          : where === undefined
            ? mt("mappings.editor.error", { message: problem.message })
            : mt("mappings.editor.syntaxError", {
                line: String(where.line),
                column: String(where.column),
                message: problem.message,
              })}
      </p>
    </div>
  );
}
