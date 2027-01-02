import type { Components } from "@libredi/contracts/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { saveBytes } from "../../download.ts";
import { BusyButton } from "../../focus.tsx";
import { useI18n } from "../../i18n/i18n.tsx";
import { decodeStart } from "../../segments.ts";
import { useSession } from "../../session.tsx";
import { FILE_CALL } from "../../slow-calls.ts";
import { FileProblem } from "./FileProblem.tsx";
import { useDetailText } from "./messages.ts";
import { MOST_LISTED } from "./timeline.ts";
import { versionLabels } from "./versions.ts";

type History = Components["schemas"]["MessageHistory"];
type OutputFile = History["outputs"][number]["files"][number];

/** Characters of a file shown at most: a larger one is downloaded. */
const MOST_TEXT = 100_000;

/** What the partner answered: the proof to show when it says it has nothing. */
function Receipt({ receipt }: { receipt: NonNullable<OutputFile["receipt"]> }) {
  const { language } = useI18n();
  const dt = useDetailText();
  const dates = new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "medium" });
  return (
    <details>
      <summary>{dt("detail.receipt")}</summary>
      <dl className="details">
        <dt>{dt("detail.receipt.at")}</dt>
        <dd>
          <time dateTime={receipt.at}>{dates.format(new Date(receipt.at))}</time>
        </dd>
        <dt>{dt("detail.receipt.disposition")}</dt>
        <dd>
          <code className="wrap">{receipt.disposition}</code>
        </dd>
        <dt>{dt("detail.receipt.mic")}</dt>
        <dd>
          <code className="wrap">{receipt.mic}</code>
        </dd>
        <dt>{dt("detail.receipt.messageId")}</dt>
        <dd>
          <code className="wrap">{receipt.messageId}</code>
        </dd>
      </dl>
    </details>
  );
}

function FileRow({ messageId, file }: { messageId: string; file: OutputFile }) {
  const { language } = useI18n();
  const dt = useDetailText();
  const { api } = useSession();
  const queryClient = useQueryClient();
  const previewId = useId();
  const [shown, setShown] = useState(false);
  const fileQuery = {
    queryKey: ["message-file", messageId, file.sha256],
    queryFn: () =>
      api.getMessageFile({ params: { id: messageId, sha256: file.sha256 } }, FILE_CALL),
    // The bytes of an archived file never change.
    staleTime: Number.POSITIVE_INFINITY,
  };
  const content = useQuery({ ...fileQuery, enabled: shown });
  // From the cache when the file was shown, else fetched once for the download.
  const download = useMutation({
    mutationFn: () => queryClient.fetchQuery(fileQuery),
    onSuccess: (bytes) => saveBytes(bytes, file.fileName),
  });
  const dates = new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "medium" });
  const sizes = new Intl.NumberFormat(language, { style: "unit", unit: "byte" });

  const start = content.data === undefined ? undefined : decodeStart(content.data, MOST_TEXT);
  return (
    <>
      <tr>
        <th scope="row">
          <code>{file.fileName}</code>
        </th>
        <td>{sizes.format(file.size)}</td>
        <td>
          {file.deliveredAt === null ? (
            dt("detail.outputs.notDelivered")
          ) : (
            <time dateTime={file.deliveredAt}>{dates.format(new Date(file.deliveredAt))}</time>
          )}
          {file.receipt && <Receipt receipt={file.receipt} />}
        </td>
        <td className="actions">
          <button
            type="button"
            aria-expanded={shown}
            aria-controls={previewId}
            onClick={() => setShown(!shown)}
          >
            {dt(shown ? "detail.outputs.hide" : "detail.outputs.show", { name: file.fileName })}
          </button>{" "}
          <BusyButton busy={download.isPending} onClick={() => download.mutate()}>
            {dt("detail.download", { name: file.fileName })}
          </BusyButton>
        </td>
      </tr>
      <tr id={previewId} hidden={!shown}>
        <td colSpan={4}>
          {!shown ? null : content.isPending ? (
            <p role="status">{dt("detail.outputs.loading")}</p>
          ) : content.isError ? (
            <FileProblem error={content.error} text={dt("detail.outputs.error")} />
          ) : (
            <>
              {start?.truncated === true && (
                <p className="hint">{dt("detail.text.truncated", { count: MOST_TEXT })}</p>
              )}
              <pre className="file-text">{start?.text}</pre>
            </>
          )}
        </td>
      </tr>
      {download.isError && (
        <tr>
          <td colSpan={4}>
            <FileProblem error={download.error} text={dt("detail.outputs.error")} />
          </td>
        </tr>
      )}
    </>
  );
}

/** The outputs of a message, oldest first: each run of its mappings, with its files. */
export function OutputsPanel({ messageId, history }: { messageId: string; history: History }) {
  const { language } = useI18n();
  const dt = useDetailText();
  const dates = new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "medium" });
  return (
    <>
      <h2 className="visually-hidden">{dt("detail.tab.outputs")}</h2>
      {history.outputs.length === 0 && <p className="hint">{dt("detail.outputs.none")}</p>}
      {history.outputs.reduce((sum, output) => sum + output.files.length, 0) >= MOST_LISTED && (
        <p>{dt("detail.outputs.cut", { count: MOST_LISTED })}</p>
      )}
      {history.outputs.map((output) => (
        <table key={output.version} className="output-files">
          <caption>
            {dt("detail.outputs.heading", {
              version: String(output.version),
              date: dates.format(new Date(output.createdAt)),
            })}
            {output.mappings.length > 0 && (
              <span className="hint">
                {" "}
                {dt("detail.outputs.versions", {
                  versions: versionLabels(output.mappings).join(", "),
                })}
              </span>
            )}
          </caption>
          <thead>
            <tr>
              <th scope="col">{dt("detail.outputs.file")}</th>
              <th scope="col">{dt("detail.outputs.size")}</th>
              <th scope="col">{dt("detail.outputs.delivered")}</th>
              <th scope="col">{dt("detail.outputs.actions")}</th>
            </tr>
          </thead>
          <tbody>
            {output.files.map((file) => (
              <FileRow key={file.sha256} messageId={messageId} file={file} />
            ))}
          </tbody>
        </table>
      ))}
    </>
  );
}
