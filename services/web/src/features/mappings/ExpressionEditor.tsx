import { type ReactNode, useId, useMemo, useRef } from "react";
import { checkExpression, lineAndColumn } from "./document.ts";
import { highlight } from "./highlight.ts";
import { useMappingsText } from "./messages.ts";

/**
 * A JSONata expression, edited in a native text area so that the keyboard, selection, undo and
 * screen readers work as everywhere else. A coloured copy of the text sits behind it, hidden from
 * assistive technologies, with the character where the expression fails marked. The error is
 * also written out under the field, with its line and column.
 */
export function ExpressionEditor({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const mt = useMappingsText();
  const id = useId();
  const layer = useRef<HTMLPreElement>(null);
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
          id={`${id}-input`}
          className="expression-input"
          value={value}
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
          rows={Math.min(12, Math.max(2, value.split("\n").length + 1))}
          aria-invalid={problem === null ? "false" : "true"}
          aria-describedby={`${id}-status`}
          onChange={(event) => onChange(event.target.value)}
          onScroll={(event) => {
            if (layer.current) {
              layer.current.scrollTop = event.currentTarget.scrollTop;
              layer.current.scrollLeft = event.currentTarget.scrollLeft;
            }
          }}
        />
      </div>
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
