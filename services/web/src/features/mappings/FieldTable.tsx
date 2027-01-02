import type { Finding } from "@libredi/mapping";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { Suggestion } from "./completion.ts";
import type { Confidence, FieldChange, FieldRow } from "./document.ts";
import { ExpressionEditor } from "./ExpressionEditor.tsx";
import { highlight } from "./highlight.ts";
import { type MappingsKey, useMappingsText } from "./messages.ts";

const CONFIDENCE: Record<Confidence, MappingsKey> = {
  high: "mappings.confidence.high",
  medium: "mappings.confidence.medium",
  low: "mappings.confidence.low",
};

/** An expression, coloured, read-only. */
export function Code({ source }: { source: string }) {
  return (
    <code className="expression-code">
      {highlight(source).map((token, index) => (
        // The tokens of one expression never move: their place is their identity.
        <span key={index} className={`token-${token.kind}`}>
          {token.text}
        </span>
      ))}
    </code>
  );
}

/** The id of the filter of the fields: where the focus goes when the field edited is filtered out. */
export const FILTER_ID = "fields-filter";

/** The fields of the mapping, one row each, with a button to edit each one. */
export function FieldTable({
  rows,
  findings,
  selected,
  onSelect,
}: {
  rows: readonly FieldRow[];
  /** What the lint found, each under its field. */
  findings: readonly Finding[];
  selected: string | undefined;
  onSelect: (key: string) => void;
}) {
  const mt = useMappingsText();
  const filterId = FILTER_ID;
  const [onlyLow, setOnlyLow] = useState(false);
  const byField = useMemo(() => {
    const map = new Map<string | null, Finding[]>();
    for (const finding of findings) {
      map.set(finding.field, [...(map.get(finding.field) ?? []), finding]);
    }
    return map;
  }, [findings]);
  const shown = onlyLow ? rows.filter((row) => row.confidence === "low") : rows;
  return (
    <section aria-labelledby={`${filterId}-title`}>
      <h2 id={`${filterId}-title`}>{mt("mappings.fields.title")}</h2>
      <p>
        <input
          id={filterId}
          type="checkbox"
          checked={onlyLow}
          onChange={(event) => setOnlyLow(event.target.checked)}
        />{" "}
        <label htmlFor={filterId}>{mt("mappings.fields.filterLow")}</label>
      </p>
      <div className="table-scroll">
        <table className="field-table">
          <caption className="visually-hidden">{mt("mappings.fields.title")}</caption>
          <thead>
            <tr>
              <th scope="col">{mt("mappings.column.field")}</th>
              <th scope="col">{mt("mappings.column.expression")}</th>
              <th scope="col">{mt("mappings.column.confidence")}</th>
              <th scope="col">{mt("mappings.column.spec")}</th>
              <th scope="col">{mt("mappings.column.note")}</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((row) => (
              <tr
                key={row.key}
                className={[
                  row.confidence === "low" ? "confidence-low" : "",
                  row.key === selected ? "selected" : "",
                ].join(" ")}
                aria-current={row.key === selected ? "true" : undefined}
              >
                <th scope="row" className={`depth-${Math.min(row.path.length - 1, 4)}`}>
                  <button
                    type="button"
                    id={fieldButtonId(row.key)}
                    className="link-button"
                    aria-label={mt("mappings.edit", { field: row.key })}
                    onClick={() => onSelect(row.key)}
                  >
                    {row.path[row.path.length - 1]}
                  </button>
                </th>
                <td>
                  {row.kind === "leaf" ? (
                    <Code source={row.expression ?? ""} />
                  ) : row.kind === "repeat" ? (
                    mt("mappings.kind.repeat", { forEach: row.forEach ?? "" })
                  ) : (
                    mt("mappings.kind.group")
                  )}
                  <FindingList
                    label={mt("mappings.findings.labelOf", { field: row.key })}
                    findings={byField.get(row.key) ?? []}
                  />
                </td>
                <td>
                  {row.confidence === undefined ? (
                    ""
                  ) : (
                    <span className={`confidence confidence-${row.confidence}`}>
                      {mt(CONFIDENCE[row.confidence])}
                    </span>
                  )}
                </td>
                <td>
                  {row.specRef === undefined ? (
                    ""
                  ) : row.specRef.url === undefined ? (
                    [row.specRef.source, row.specRef.location].filter(Boolean).join(", ")
                  ) : (
                    <a href={row.specRef.url} rel="noreferrer noopener" target="_blank">
                      {[row.specRef.source, row.specRef.location].filter(Boolean).join(", ")}
                    </a>
                  )}
                </td>
                <td>{row.note ?? ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** What the lint found, in its own words, which are English. */
export function FindingList({ label, findings }: { label: string; findings: readonly Finding[] }) {
  if (findings.length === 0) return null;
  return (
    <ul className="findings" aria-label={label}>
      {findings.map(({ rule, field, message, position }) => (
        <li key={`${rule}-${field}-${position}-${message}`} lang="en">
          {message}
        </li>
      ))}
    </ul>
  );
}

/** The id of the button that opens a field, for the focus to come back to it. */
export const fieldButtonId = (key: string) => `field-${key}`;

/** The editor of one field: its expression, confidence, specification and note. */
export function FieldPanel({
  row,
  findings,
  onChange,
  onClose,
  complete,
}: {
  row: FieldRow;
  /** What the lint found in this field. */
  findings: readonly Finding[];
  /** The names of the input to offer in the expression, when there is an input to read them from. */
  complete?: (text: string, caret: number, explicit: boolean) => Suggestion | undefined;
  onChange: (change: FieldChange) => void;
  onClose: () => void;
}) {
  const mt = useMappingsText();
  const id = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  // The panel opens on the field chosen: the focus goes to it, for the keyboard and screen readers.
  useEffect(() => {
    heading.current?.focus();
  }, []);
  const spec = row.specRef ?? { source: "" };
  const setSpec = (part: "source" | "location" | "url", value: string) =>
    onChange({ specRef: { ...spec, [part]: value } });
  return (
    <section className="field-panel" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`} ref={heading} tabIndex={-1}>
        {mt("mappings.editor.title", { field: row.key })}
      </h2>
      {row.kind === "leaf" ? (
        <ExpressionEditor
          label={mt("mappings.editor.expression")}
          value={row.expression ?? ""}
          findings={findings}
          onChange={(expression) => onChange({ expression })}
          {...(complete === undefined ? {} : { complete })}
        />
      ) : row.kind === "repeat" ? (
        <ExpressionEditor
          label={mt("mappings.editor.forEach")}
          value={row.forEach ?? ""}
          findings={findings}
          onChange={(forEach) => onChange({ forEach })}
          {...(complete === undefined ? {} : { complete })}
        />
      ) : null}
      <p>
        <label htmlFor={`${id}-confidence`}>{mt("mappings.column.confidence")}</label>
        <select
          id={`${id}-confidence`}
          value={row.confidence ?? ""}
          onChange={(event) =>
            onChange({ confidence: (event.target.value || null) as Confidence | null })
          }
        >
          <option value="">{mt("mappings.confidence.none")}</option>
          <option value="high">{mt("mappings.confidence.high")}</option>
          <option value="medium">{mt("mappings.confidence.medium")}</option>
          <option value="low">{mt("mappings.confidence.low")}</option>
        </select>
      </p>
      <p>
        <label htmlFor={`${id}-source`}>{mt("mappings.editor.specSource")}</label>
        <input
          id={`${id}-source`}
          value={spec.source}
          onChange={(event) => setSpec("source", event.target.value)}
        />
      </p>
      <p>
        <label htmlFor={`${id}-location`}>{mt("mappings.editor.specLocation")}</label>
        <input
          id={`${id}-location`}
          value={spec.location ?? ""}
          onChange={(event) => setSpec("location", event.target.value)}
        />
      </p>
      <p>
        <label htmlFor={`${id}-url`}>{mt("mappings.editor.specUrl")}</label>
        <input
          id={`${id}-url`}
          type="url"
          value={spec.url ?? ""}
          onChange={(event) => setSpec("url", event.target.value)}
        />
      </p>
      <p>
        <label htmlFor={`${id}-note`}>{mt("mappings.editor.note")}</label>
        <textarea
          id={`${id}-note`}
          value={row.note ?? ""}
          rows={2}
          onChange={(event) => onChange({ note: event.target.value || null })}
        />
      </p>
      <button type="button" onClick={onClose}>
        {mt("mappings.editor.close")}
      </button>
    </section>
  );
}
