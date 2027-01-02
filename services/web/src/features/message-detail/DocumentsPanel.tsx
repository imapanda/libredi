import type { Components } from "@libredi/contracts/api";
import { useQuery } from "@tanstack/react-query";
import { useId, useMemo, useState } from "react";
import { saveBytes } from "../../download.ts";
import { useI18n } from "../../i18n/i18n.tsx";
import { decodeFile, decodeStart } from "../../segments.ts";
import { useSession } from "../../session.tsx";
import { FILE_CALL } from "../../slow-calls.ts";
import { messageTypeName } from "../message-types/names.ts";
import { FileProblem } from "./FileProblem.tsx";
import { JsonTree } from "./JsonTree.tsx";
import { type DetailKey, useDetailText } from "./messages.ts";
import { MOST_LISTED } from "./timeline.ts";

type Message = Components["schemas"]["Message"];
type History = Components["schemas"]["MessageHistory"];
type Document = History["documents"][number];
type Form = "edifact" | "canonical";

/** Characters of a document that is not JSON shown at most. */
const MOST_TEXT = 100_000;

/** Bytes of a document read as JSON at most; a larger one shows the beginning of its text. */
const MOST_JSON_BYTES = 5 * 1024 * 1024;

/** The JSON of a document, or the beginning of its text when it is not JSON or too large. */
function readDocument(
  bytes: Uint8Array,
): { json: true; value: unknown } | { json: false; text: string; truncated: boolean } {
  if (bytes.byteLength <= MOST_JSON_BYTES) {
    try {
      return { json: true, value: JSON.parse(decodeFile(bytes)) };
    } catch {
      // Not JSON: its text, below.
    }
  }
  return { json: false, ...decodeStart(bytes, MOST_TEXT) };
}

function DocumentForm({
  message,
  document,
  form,
  title,
}: {
  message: Message;
  document: Document;
  form: Form;
  title: string;
}) {
  const dt = useDetailText();
  const { api } = useSession();
  const id = useId();
  const file = document[form];
  const content = useQuery({
    queryKey: ["message-file", message.id, file?.sha256],
    queryFn: () =>
      api.getMessageFile({ params: { id: message.id, sha256: file?.sha256 ?? "" } }, FILE_CALL),
    enabled: file !== null,
    // The bytes of an archived file never change.
    staleTime: Number.POSITIVE_INFINITY,
  });
  const name = `${message.id}-${document.position}.${form}.json`;
  const read = useMemo(
    () => (content.data === undefined ? undefined : readDocument(content.data)),
    [content.data],
  );
  return (
    <section aria-labelledby={`${id}-title`} className="document-form">
      <h3 id={`${id}-title`}>{title}</h3>
      {file === null ? (
        <p className="hint">{dt("detail.documents.missing")}</p>
      ) : content.isPending ? (
        <p role="status">{dt("detail.documents.loading")}</p>
      ) : content.isError ? (
        <FileProblem error={content.error} text={dt("detail.documents.error")} />
      ) : (
        <>
          <p>
            <button type="button" onClick={() => saveBytes(content.data, name)}>
              {dt("detail.download", { name })}
            </button>
          </p>
          {read?.json === true ? (
            <JsonTree value={read.value} name={title} />
          ) : (
            <>
              <p className="hint">{dt("detail.documents.notJson")}</p>
              {read?.truncated === true && (
                <p className="hint">{dt("detail.text.truncated", { count: MOST_TEXT })}</p>
              )}
              <pre className="file-text">{read?.text}</pre>
            </>
          )}
        </>
      )}
    </section>
  );
}

function DocumentItem({
  message,
  document,
  forms,
  initiallyOpen,
}: {
  message: Message;
  document: Document;
  forms: readonly (readonly [Form, DetailKey])[];
  initiallyOpen: boolean;
}) {
  const dt = useDetailText();
  const { language } = useI18n();
  const [open, setOpen] = useState(initiallyOpen);
  // Once opened, kept: closing and opening again keeps what was unfolded in its trees.
  const [opened, setOpened] = useState(initiallyOpen);
  const about = [
    messageTypeName(document.messageType, language) ?? "",
    [document.messageType, document.messageVersion].filter((part) => part !== null).join(" "),
    document.reference === null
      ? ""
      : dt("detail.documents.reference", { reference: document.reference }),
  ].filter((part) => part !== "");
  return (
    <li>
      <details
        open={open}
        onToggle={(event) => {
          setOpen(event.currentTarget.open);
          if (event.currentTarget.open) setOpened(true);
        }}
      >
        <summary>
          {dt("detail.documents.heading", { position: String(document.position) })}
          {about.length > 0 && ` (${about.join(", ")})`}
        </summary>
        {/* Loaded once opened: a file can have hundreds of documents. */}
        {opened && (
          <div className="side-by-side">
            {forms.map(([form, title]) => (
              <DocumentForm
                key={form}
                message={message}
                document={document}
                form={form}
                title={dt(title)}
              />
            ))}
          </div>
        )}
      </details>
    </li>
  );
}

/**
 * The documents of a message in their two forms, side by side, in the order the data flows:
 * inbound, the EDIFACT message read from the file, then the canonical document the mappings gave;
 * outbound, the canonical document read from the ERP file, then the EDIFACT message written.
 */
export function DocumentsPanel({ message, history }: { message: Message; history: History }) {
  const dt = useDetailText();
  const forms =
    message.direction === "inbound"
      ? ([
          ["edifact", "detail.documents.edifactIn"],
          ["canonical", "detail.documents.canonicalIn"],
        ] as const)
      : ([
          ["canonical", "detail.documents.canonicalOut"],
          ["edifact", "detail.documents.edifactOut"],
        ] as const);
  return (
    <>
      <h2 className="visually-hidden">{dt("detail.tab.documents")}</h2>
      {history.documents.length === 0 ? (
        <p className="hint">{dt("detail.documents.none")}</p>
      ) : (
        <>
          <p className="hint">{dt("detail.documents.intro")}</p>
          {history.documents.length >= MOST_LISTED && (
            <p>{dt("detail.documents.cut", { count: MOST_LISTED })}</p>
          )}
          <ul className="documents">
            {history.documents.map((document) => (
              <DocumentItem
                key={document.position}
                message={message}
                document={document}
                forms={forms}
                initiallyOpen={history.documents.length === 1}
              />
            ))}
          </ul>
        </>
      )}
    </>
  );
}
