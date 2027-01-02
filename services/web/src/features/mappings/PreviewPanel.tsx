import { type Difference, diffJson, type Mapping } from "@libredi/mapping";
import { useEffect, useId, useMemo, useState } from "react";
import { fieldOfOutputPath } from "./document.ts";
import { type MappingsKey, useMappingsText } from "./messages.ts";
import type { PreviewResult, PreviewRunner } from "./preview.ts";

interface Fixture {
  readonly name: string;
  readonly input: unknown;
  readonly expected: unknown;
}

const KIND: Record<Difference["kind"], MappingsKey> = {
  changed: "mappings.diff.changed",
  missing: "mappings.diff.missing",
  unexpected: "mappings.diff.unexpected",
};

const json = (value: unknown) => JSON.stringify(value, null, 2) ?? "";

type Parsed = { ok: true; value: unknown } | { ok: false; message: string };
function parseJson(text: string): Parsed {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

/** The texts of fixtures that are not valid JSON yet, by {@link unfinishedKey}. */
export type Unfinished = ReadonlyMap<string, string>;
const unfinishedKey = (index: number, part: "input" | "expected") => `${index}-${part}`;

/**
 * A JSON value edited as text, written back only while it is valid JSON. Until then the page keeps
 * the text, since it is in no document: it is not lost to a change made elsewhere.
 */
function JsonField({
  label,
  value,
  unfinished,
  onUnfinished,
  onChange,
}: {
  label: string;
  value: unknown;
  /** What was typed, while it is not valid JSON. */
  unfinished: string | undefined;
  onUnfinished: (text: string | undefined) => void;
  onChange: (value: unknown) => void;
}) {
  const mt = useMappingsText();
  const id = useId();
  const kept = json(value);
  const [valid, setValid] = useState(kept);
  // A value changed elsewhere: show it, unless it is what is being typed.
  useEffect(() => {
    setValid((current) => {
      const parsed = parseJson(current);
      return parsed.ok && json(parsed.value) === kept ? current : kept;
    });
  }, [kept]);
  const text = unfinished ?? valid;
  const parsed = unfinished === undefined ? undefined : parseJson(unfinished);
  const error = parsed?.ok === false ? parsed.message : undefined;
  return (
    <p className="json-field">
      <label htmlFor={id}>{label}</label>
      <textarea
        id={id}
        value={text}
        spellCheck={false}
        rows={Math.min(16, Math.max(4, text.split("\n").length))}
        aria-invalid={error === undefined ? "false" : "true"}
        aria-describedby={error === undefined ? undefined : `${id}-error`}
        onChange={(event) => {
          const typed = event.target.value;
          const read = parseJson(typed);
          onUnfinished(read.ok ? undefined : typed);
          if (read.ok) {
            setValid(typed);
            onChange(read.value);
          }
        }}
      />
      {error !== undefined && (
        <span id={`${id}-error`} className="field-error">
          {mt("mappings.preview.notJson", { message: error })}
        </span>
      )}
    </p>
  );
}

/**
 * The output of the mapping on a fixture, run as the user types, and how it differs from what the
 * fixture expects, path by path. A difference on a field of low confidence is marked: it is where
 * a review is most needed.
 */
export function PreviewPanel({
  mapping,
  fixtures,
  lowConfidence,
  runner,
  unfinished,
  onUnfinished,
  onChangeFixture,
}: {
  mapping: Mapping;
  fixtures: readonly Fixture[];
  /** The keys of the fields with low confidence, such as `rows.unit`. */
  lowConfidence: ReadonlySet<string>;
  runner: PreviewRunner;
  unfinished: Unfinished;
  onUnfinished: (unfinished: Unfinished) => void;
  onChangeFixture: (index: number, part: "input" | "expected", value: unknown) => void;
}) {
  const mt = useMappingsText();
  const id = useId();
  const [index, setIndex] = useState(0);
  const fixture = fixtures[Math.min(index, fixtures.length - 1)];
  const [result, setResult] = useState<PreviewResult | undefined>();
  const [running, setRunning] = useState(false);

  useEffect(() => {
    if (fixture === undefined) return;
    let current = true;
    setRunning(true);
    // A short pause, so that each key typed does not start a run.
    const timer = setTimeout(() => {
      void runner.run(mapping, fixture.input).then((next) => {
        if (!current) return;
        setResult(next);
        setRunning(false);
      });
    }, 150);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [mapping, fixture, runner]);

  const differences = useMemo(
    () => (result?.ok && fixture ? diffJson(fixture.expected, result.output) : []),
    [result, fixture],
  );

  if (fixture === undefined) {
    return (
      <section aria-labelledby={`${id}-title`}>
        <h2 id={`${id}-title`}>{mt("mappings.preview.title")}</h2>
        <p>{mt("mappings.preview.noFixture")}</p>
      </section>
    );
  }
  const position = Math.min(index, fixtures.length - 1);
  const textOf = (part: "input" | "expected") => ({
    unfinished: unfinished.get(unfinishedKey(position, part)),
    onUnfinished: (text: string | undefined) => {
      const next = new Map(unfinished);
      if (text === undefined) next.delete(unfinishedKey(position, part));
      else next.set(unfinishedKey(position, part), text);
      onUnfinished(next);
    },
  });
  return (
    <section className="preview" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>{mt("mappings.preview.title")}</h2>
      <p>
        <label htmlFor={`${id}-fixture`}>{mt("mappings.preview.fixture")}</label>
        <select
          id={`${id}-fixture`}
          value={position}
          onChange={(event) => setIndex(Number(event.target.value))}
        >
          {fixtures.map((item, at) => (
            // Fixtures are listed in the order of the file, which is their identity here.
            <option key={at} value={at}>
              {item.name}
            </option>
          ))}
        </select>
      </p>
      <div className="preview-columns">
        <JsonField
          key={`input-${position}`}
          label={mt("mappings.preview.input")}
          value={fixture.input}
          {...textOf("input")}
          onChange={(value) => onChangeFixture(position, "input", value)}
        />
        <JsonField
          key={`expected-${position}`}
          label={mt("mappings.preview.expected")}
          value={fixture.expected}
          {...textOf("expected")}
          onChange={(value) => onChangeFixture(position, "expected", value)}
        />
      </div>
      <div role="status" aria-live="polite">
        {running && result === undefined ? (
          <p>{mt("mappings.preview.running")}</p>
        ) : result === undefined ? null : !result.ok ? (
          <p className="field-error">
            {result.error.field === null
              ? mt("mappings.preview.error", { message: result.error.message })
              : mt("mappings.preview.errorField", {
                  field: result.error.field,
                  message: result.error.message,
                })}
          </p>
        ) : differences.length === 0 ? (
          <p className="preview-pass">{mt("mappings.preview.pass")}</p>
        ) : (
          <p className="field-error">
            {differences.length === 1
              ? mt("mappings.preview.failOne")
              : mt("mappings.preview.fail", { count: differences.length })}
          </p>
        )}
      </div>
      {result?.ok && differences.length > 0 && (
        <div className="table-scroll">
          <table className="diff-table">
            <caption className="visually-hidden">{mt("mappings.preview.title")}</caption>
            <thead>
              <tr>
                <th scope="col">{mt("mappings.diff.path")}</th>
                <th scope="col">{mt("mappings.diff.kind")}</th>
                <th scope="col">{mt("mappings.diff.expected")}</th>
                <th scope="col">{mt("mappings.diff.actual")}</th>
              </tr>
            </thead>
            <tbody>
              {differences.map((difference) => {
                const low = lowConfidence.has(fieldOfOutputPath(difference.path));
                return (
                  <tr key={difference.path} className={low ? "confidence-low" : undefined}>
                    <th scope="row">
                      <code>{difference.path === "" ? "$" : difference.path}</code>
                      {low && (
                        <>
                          {" "}
                          <span className="confidence confidence-low">
                            {mt("mappings.diff.lowConfidence")}
                          </span>
                        </>
                      )}
                    </th>
                    <td>{mt(KIND[difference.kind])}</td>
                    <td>
                      {difference.kind === "unexpected" ? (
                        mt("mappings.diff.nothing")
                      ) : (
                        <code>{json(difference.expected)}</code>
                      )}
                    </td>
                    <td>
                      {difference.kind === "missing" ? (
                        mt("mappings.diff.nothing")
                      ) : (
                        <code>{json(difference.actual)}</code>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {result?.ok && (
        <>
          <h3>{mt("mappings.preview.output")}</h3>
          <pre className="preview-output">{json(result.output)}</pre>
          {differences.length > 0 && (
            <button
              type="button"
              onClick={() => {
                textOf("expected").onUnfinished(undefined);
                onChangeFixture(position, "expected", result.output);
              }}
            >
              {mt("mappings.preview.useOutput")}
            </button>
          )}
        </>
      )}
    </section>
  );
}
