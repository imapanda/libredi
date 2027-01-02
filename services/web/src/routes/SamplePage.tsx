import type { Components } from "@libredi/contracts/api";
import type { IssueCode } from "@libredi/edifact";
import { useMutation, useQuery } from "@tanstack/react-query";
import { type FormEvent, useId, useState } from "react";
import { useAllowedEnvironments } from "../EnvironmentSelect.tsx";
import type { FileCheck } from "../features/errors/check.ts";
import { ErrorPanel } from "../features/errors/ErrorPanel.tsx";
import { BusyButton } from "../focus.tsx";
import { useI18n } from "../i18n/i18n.tsx";
import { PageHeading } from "../PageHeading.tsx";
import { ProblemMessage } from "../ProblemMessage.tsx";
import { useSession } from "../session.tsx";
import { SAMPLE_CALL } from "../slow-calls.ts";

type Validation = Components["schemas"]["SampleValidationResult"];

/** Largest sample the api takes, in bytes. */
export const MAX_SAMPLE_BYTES = 1024 * 1024;
const NO_ROWS = { starts: [], shown: 0 } as const;

/** The bytes of a file in base64, a chunk at a time so that a large file does not overflow. */
export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/** The api's report as the error panel reads a check. */
export function asCheck(report: Validation): FileCheck {
  return {
    ok: true,
    issues: report.issues.map((issue) => ({
      code: issue.code as IssueCode,
      severity: issue.severity,
      message: issue.message,
      expected: issue.expected,
      found: issue.found,
      tag: issue.tag,
      element: issue.element,
      component: issue.component,
      offset: issue.offset,
    })),
    issueCount: report.issueCount,
    errorCount: report.errorCount,
    warningCount: report.warningCount,
    complete: report.complete,
  };
}

/**
 * Validates a sample file in the test environment (#141): an operator gives a file, picks the
 * partner overrides to apply, and reads the problems in plain language. The api checks it and
 * keeps nothing.
 */
export function SamplePage() {
  const { t } = useI18n();
  const { api } = useSession();
  const id = useId();
  const testAllowed = useAllowedEnvironments().includes("test");
  const library = useQuery({
    queryKey: ["sample-library"],
    queryFn: () => api.getSampleLibrary({ params: { environment: "test" } }),
    enabled: testAllowed,
  });
  const [file, setFile] = useState<File | undefined>(undefined);
  const [overrides, setOverrides] = useState("");
  const [tooLarge, setTooLarge] = useState(false);
  const validate = useMutation({
    mutationFn: async (chosen: File) => {
      const bytes = new Uint8Array(await chosen.arrayBuffer());
      return api.validateSample(
        {
          params: { environment: "test" },
          body: {
            content: toBase64(bytes),
            ...(overrides === "" ? {} : { overrides: [overrides] }),
          },
        },
        SAMPLE_CALL,
      );
    },
  });

  if (!testAllowed) {
    return (
      <section>
        <PageHeading title="samples.title" />
        <p role="alert">{t("samples.noTest")}</p>
      </section>
    );
  }

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (file === undefined) return;
    const large = file.size > MAX_SAMPLE_BYTES;
    setTooLarge(large);
    if (!large) validate.mutate(file);
  };
  const report = validate.data;
  const checked =
    report === undefined
      ? null
      : report.registries.length === 0
        ? t("samples.scopeEnvelopes")
        : t(report.overrides.length === 0 ? "samples.scopeRegistry" : "samples.scopeOverrides", {
            registries: report.registries.join(", "),
            overrides: report.overrides.join(", "),
          });

  return (
    <section>
      <PageHeading title="samples.title" />
      <p className="hint">{t("samples.hint")}</p>
      <form onSubmit={submit} aria-labelledby={`${id}-title`}>
        <h2 id={`${id}-title`}>{t("samples.formTitle")}</h2>
        <label htmlFor={`${id}-file`}>{t("samples.file")}</label>
        <input
          id={`${id}-file`}
          type="file"
          aria-describedby={`${id}-file-hint`}
          onChange={(event) => {
            setFile(event.target.files?.[0]);
            setTooLarge(false);
            validate.reset();
          }}
        />
        <p className="hint" id={`${id}-file-hint`}>
          {t("samples.fileHint")}
        </p>
        <label htmlFor={`${id}-overrides`}>{t("samples.overrides")}</label>
        <select
          id={`${id}-overrides`}
          value={overrides}
          aria-describedby={`${id}-overrides-hint`}
          onChange={(event) => setOverrides(event.target.value)}
        >
          <option value="">{t("samples.noOverrides")}</option>
          {library.data?.overrides.map((item) => (
            <option key={item.name} value={item.name}>
              {t("samples.overridesOption", { name: item.name, directory: item.directory })}
            </option>
          ))}
        </select>
        <p className="hint" id={`${id}-overrides-hint`}>
          {library.data === undefined
            ? ""
            : library.data.registries.length === 0
              ? t("samples.noRegistry")
              : t("samples.registries", { registries: library.data.registries.join(", ") })}
        </p>
        {library.isError && <ProblemMessage error={library.error} message="samples.libraryError" />}
        <BusyButton type="submit" busy={validate.isPending} disabled={file === undefined}>
          {t(validate.isPending ? "samples.validating" : "samples.validate")}
        </BusyButton>
      </form>

      <div aria-live="polite">
        {tooLarge && <p role="alert">{t("samples.tooLarge")}</p>}
        {validate.isError && <ProblemMessage error={validate.error} message="samples.error" />}
        {report !== undefined && file !== undefined && (
          <p role="status">
            <span aria-hidden="true">{report.valid ? "✓ " : "✗ "}</span>
            {t(report.valid ? "samples.valid" : "samples.invalid", {
              name: file.name,
              messages: report.messageCount,
            })}
          </p>
        )}
      </div>
      {report !== undefined && (
        <ErrorPanel
          check={asCheck(report)}
          rows={NO_ROWS}
          scope={checked}
          locate={(_issue, index) => {
            const where = report.issues[index];
            if (where === undefined) return null;
            return where.tag === null
              ? t("samples.whereLine", { line: String(where.line), column: String(where.column) })
              : t("samples.whereSegment", {
                  line: String(where.line),
                  column: String(where.column),
                  tag: where.tag,
                });
          }}
        />
      )}
    </section>
  );
}
