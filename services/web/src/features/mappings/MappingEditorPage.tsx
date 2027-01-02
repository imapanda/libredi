import type { Finding } from "@libredi/mapping";
import { useEffect, useId, useMemo, useState } from "react";
import type { Document } from "yaml";
import { useFocusNext } from "../../focus.tsx";
import { PageHeading } from "../../PageHeading.tsx";
import { mayDiscard, useUnsavedGuard } from "../../unsaved.ts";
import { contextValues, forEachChain, type PathTree, pathTree, suggest } from "./completion.ts";
import {
  changeField,
  changeFixture,
  type FieldChange,
  fieldRows,
  fixtures,
  mappingData,
  parseMapping,
  runnable,
  serializeMapping,
  validateMapping,
} from "./document.ts";
// A copy of contracts/mapping/examples/order-to-csv.mapping.yaml: the image is built without contracts/.
import example from "./example.mapping.yaml?raw";
import { FILTER_ID, FieldPanel, FieldTable, FindingList, fieldButtonId } from "./FieldTable.tsx";
import { useMappingsText } from "./messages.ts";
import { PreviewPanel, type Unfinished } from "./PreviewPanel.tsx";
import { createPreviewRunner, type PreviewRunner } from "./preview.ts";
import { localFileStore, type MappingStore } from "./store.ts";
import "./mappings.css";

const LINT_AFTER_MS = 400;

interface Open {
  readonly name: string;
  readonly document: Document;
  readonly changed: boolean;
}

/**
 * The mapping editor: open a mapping, review and change its fields, see the fixtures run as it
 * changes, and keep the result. `store` and `runner` are given by the tests; the page uses a local
 * file and a Web Worker otherwise.
 */
export function MappingEditorPage({
  store: givenStore,
  runner: givenRunner,
}: {
  store?: MappingStore;
  runner?: PreviewRunner;
}) {
  const mt = useMappingsText();
  const id = useId();
  const store = useMemo(() => givenStore ?? localFileStore(), [givenStore]);
  const runner = useMemo(() => givenRunner ?? createPreviewRunner(), [givenRunner]);
  useEffect(() => () => runner.close(), [runner]);

  const [open, setOpen] = useState<Open | undefined>();
  const [fileError, setFileError] = useState<string | undefined>();
  const [selected, setSelected] = useState<string | undefined>();
  const focusNext = useFocusNext();
  /** What was typed in the fixtures and is not JSON yet: a change too, which no download has. */
  const [unfinished, setUnfinished] = useState<Unfinished>(new Map());
  // The only copy of the changes is in this page until they are downloaded (#591).
  const unsaved = open !== undefined && (open.changed || unfinished.size > 0);
  useUnsavedGuard(unsaved ? mt("mappings.file.discard") : undefined);

  const data = useMemo(() => (open ? mappingData(open.document) : undefined), [open]);
  const problems = useMemo(() => (data ? validateMapping(data) : []), [data]);
  const rows = useMemo(() => (data ? fieldRows(data) : []), [data]);
  const cases = useMemo(() => (data ? fixtures(data) : []), [data]);
  const mapping = useMemo(() => (data ? runnable(data) : undefined), [data]);
  const low = useMemo(
    () => new Set(rows.filter((row) => row.confidence === "low").map((row) => row.key)),
    [rows],
  );
  const row = rows.find((candidate) => candidate.key === selected);
  const [found, setFound] = useState<readonly Finding[]>([]);
  useEffect(() => {
    // One that does not follow the contract is not read: what is wrong with it is said already.
    if (mapping === undefined || problems.length > 0) return;
    let current = true;
    // After a pause longer than that of the preview, which answers what was just typed.
    const timer = setTimeout(() => {
      runner.lint(mapping).then(
        (findings) => {
          if (current && findings !== undefined) setFound(findings);
        },
        // It is a help: without it, the editor is as it was.
        () => {},
      );
    }, LINT_AFTER_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [mapping, problems, runner]);
  // What was found in an expression says nothing of the one that replaced it.
  const findings = useMemo(() => {
    const expressions = new Map(rows.map((one) => [one.key, one.expression ?? one.forEach]));
    return found.filter(
      ({ field, expression }) =>
        field === null ||
        (expressions.has(field) &&
          (expression === undefined || expression === expressions.get(field))),
    );
  }, [found, rows]);

  // Completion of the input paths: the names of the input of the first fixture, from where the
  // field being edited reads it (inside the forEach around it).
  const input = cases[0]?.input;
  const root = useMemo(() => pathTree(input === undefined ? [] : [input]), [input]);
  const chain = useMemo(() => (row ? forEachChain(rows, row.path) : []), [rows, row]);
  const [inside, setInside] = useState<PathTree>();
  useEffect(() => {
    if (input === undefined || chain.length === 0) return;
    let current = true;
    void contextValues(input, chain).then((values) => {
      if (current) setInside(pathTree(values));
    });
    return () => {
      current = false;
    };
  }, [input, chain]);
  const here = chain.length === 0 ? root : inside;
  const complete =
    input === undefined || here === undefined
      ? undefined
      : (text: string, caret: number, explicit: boolean) =>
          suggest(text, caret, here, root, explicit);

  const load = (name: string, text: string) => {
    const parsed = parseMapping(text);
    if (!parsed.ok) {
      setFileError(mt("mappings.file.notYaml", { message: parsed.message }));
      return;
    }
    setFileError(undefined);
    if (!mayDiscard()) return;
    setSelected(undefined);
    setUnfinished(new Map());
    setFound([]);
    setOpen({ name, document: parsed.document, changed: false });
  };
  const change = (next: (document: Document) => Document) =>
    setOpen((current) =>
      current === undefined
        ? current
        : { ...current, document: next(current.document), changed: true },
    );

  return (
    <section className="mapping-editor">
      <PageHeading title="nav.mappings" />
      <p>{mt("mappings.intro")}</p>
      <p className="hint">{mt("mappings.file.storage")}</p>
      <div className="toolbar">
        <button
          type="button"
          onClick={() => {
            store.open().then(
              (file) => file && load(file.name, file.text),
              () => setFileError(mt("mappings.file.unreadable")),
            );
          }}
        >
          {mt("mappings.file.open")}
        </button>
        <button type="button" onClick={() => load("order-to-csv.mapping.yaml", example)}>
          {mt("mappings.file.example")}
        </button>
        {open && (
          <button
            type="button"
            onClick={() => {
              const { name, document } = open;
              // A change made while it was being saved is not in the file.
              void store
                .save({ name, text: serializeMapping(document) })
                .then(() =>
                  setOpen((current) =>
                    current?.document === document ? { ...current, changed: false } : current,
                  ),
                );
            }}
          >
            {mt("mappings.file.download")}
          </button>
        )}
      </div>
      {fileError !== undefined && (
        <p role="alert" className="field-error">
          {fileError}
        </p>
      )}
      {open === undefined || data === undefined || mapping === undefined ? (
        <p>{mt("mappings.empty")}</p>
      ) : (
        <>
          <p>
            {mt("mappings.file.name", { name: open.name })}
            {unsaved && (
              <>
                {" "}
                <span className="badge">{mt("mappings.file.unsaved")}</span>
              </>
            )}
          </p>
          <p>
            {mt("mappings.summary", {
              name: typeof data["name"] === "string" ? data["name"] : open.name,
              version: String(data["version"] ?? "?"),
              fields: rows.length,
              low: low.size,
            })}
          </p>
          <div role="status" aria-labelledby={`${id}-contract`}>
            {problems.length === 0 ? (
              <p id={`${id}-contract`} className="preview-pass">
                {mt("mappings.valid")}
              </p>
            ) : (
              <>
                <p id={`${id}-contract`} className="field-error">
                  {mt("mappings.invalid")}
                </p>
                <ul>
                  {problems.map((problem) => (
                    <li key={`${problem.where}:${problem.message}`}>
                      {mt("mappings.problem", {
                        where:
                          problem.where === "" ? mt("mappings.problem.document") : problem.where,
                        message: problem.message,
                      })}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>
          <div role="status">
            {findings.length > 0 && (
              <p>{mt("mappings.findings.count", { count: findings.length })}</p>
            )}
          </div>
          {findings.length > 0 && <p className="hint">{mt("mappings.findings.hint")}</p>}
          <FindingList
            label={mt("mappings.findings.label")}
            findings={findings.filter(({ field }) => field === null)}
          />
          <div className="mapping-columns">
            <div>
              <FieldTable
                rows={rows}
                findings={findings}
                selected={selected}
                onSelect={setSelected}
              />
              {row && (
                <FieldPanel
                  key={row.key}
                  row={row}
                  findings={findings.filter(({ field }) => field === row.key)}
                  onChange={(fieldChange: FieldChange) =>
                    change((document) => changeField(document, row.path, fieldChange))
                  }
                  onClose={() => {
                    setSelected(undefined);
                    // A field the filter no longer shows has no button: then the filter itself.
                    focusNext(fieldButtonId(row.key), FILTER_ID);
                  }}
                  {...(complete === undefined ? {} : { complete })}
                />
              )}
            </div>
            <PreviewPanel
              mapping={mapping}
              fixtures={cases}
              lowConfidence={low}
              runner={runner}
              unfinished={unfinished}
              onUnfinished={setUnfinished}
              onChangeFixture={(index, part, value) =>
                change((document) => changeFixture(document, index, part, value))
              }
            />
          </div>
        </>
      )}
    </section>
  );
}
