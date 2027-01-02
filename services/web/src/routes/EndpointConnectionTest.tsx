import type { Components } from "@libredi/contracts/api";
import { useMutation } from "@tanstack/react-query";
import { useId, useState } from "react";
import type { EnvironmentKey } from "../EnvironmentSelect.tsx";
import { MissingForTest } from "../features/endpoints/EndpointForm.tsx";
import { BusyButton, useFocusOnOpen } from "../focus.tsx";
import { useI18n } from "../i18n/i18n.tsx";
import { ProblemMessage } from "../ProblemMessage.tsx";
import { useSession } from "../session.tsx";

type Endpoint = Components["schemas"]["Endpoint"];
type Step = Components["schemas"]["EndpointTestStep"];

/** Kinds the connectors can reach; AS2 is not tested. */
export const TESTABLE_KINDS: readonly Endpoint["kind"][] = [
  "sftp-remote",
  "ftp-remote",
  "local-folder",
  "http-webhook",
  "mailbox",
  "sftp-folder",
];
/** Kinds whose folder the test may write to. */
const WRITABLE_KINDS: readonly Endpoint["kind"][] = [
  "sftp-remote",
  "ftp-remote",
  "local-folder",
  "sftp-folder",
];

/**
 * The connection test of one endpoint: the operator chooses whether to check writing too, runs
 * it, and reads the result step by step. Each step says passed or failed in words and with a
 * symbol, never by colour alone; the outcome is announced.
 */
export function EndpointConnectionTest({
  environment,
  endpoint,
  onClose,
}: {
  environment: EnvironmentKey;
  endpoint: Endpoint;
  onClose: () => void;
}) {
  const { t, language } = useI18n();
  const { api } = useSession();
  const id = useId();
  // The panel opens on its heading, so that a keyboard or screen reader user lands in it.
  const heading = useFocusOnOpen<HTMLHeadingElement>();
  const [write, setWrite] = useState(false);
  const writable = WRITABLE_KINDS.includes(endpoint.kind);
  const run = useMutation({
    mutationFn: () =>
      api.testEndpoint({
        params: { environment, id: endpoint.id },
        query: { write: writable && write ? "true" : "false" },
      }),
  });
  const dates = new Intl.DateTimeFormat(language, { dateStyle: "medium" });
  const seconds = new Intl.NumberFormat(language, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const milliseconds = new Intl.NumberFormat(language, { style: "unit", unit: "millisecond" });

  const facts = (step: Step): string[] => [
    ...(step.daysLeft === undefined || step.certificateNotAfter === undefined
      ? []
      : [
          t("endpointTest.certificate", {
            date: dates.format(new Date(step.certificateNotAfter)),
            days: step.daysLeft,
          }),
        ]),
    ...(step.hostKeyFingerprint === undefined
      ? []
      : [t("endpointTest.hostKey", { fingerprint: step.hostKeyFingerprint })]),
    ...(step.fileCount === undefined
      ? []
      : [t("endpointTest.fileCount", { count: step.fileCount })]),
  ];

  return (
    <section aria-labelledby={`${id}-title`} className="panel">
      <h2 id={`${id}-title`} ref={heading} tabIndex={-1}>
        {t("endpointTest.title", { name: endpoint.name })}
      </h2>
      <p className="hint">{t("endpointTest.hint")}</p>
      {endpoint.kind === "sftp-folder" && <p className="hint">{t("endpointTest.gatewayHint")}</p>}
      <MissingForTest kind={endpoint.kind} settings={endpoint.settings} />
      {writable && (
        <label>
          <input
            type="checkbox"
            checked={write}
            onChange={(event) => setWrite(event.target.checked)}
          />{" "}
          {t("endpointTest.write")}
        </label>
      )}
      <div className="row">
        <BusyButton busy={run.isPending} onClick={() => run.mutate()}>
          {t(run.isPending ? "endpointTest.running" : "endpointTest.run")}
        </BusyButton>
        <button type="button" onClick={onClose}>
          {t("endpointTest.close")}
        </button>
      </div>

      <div aria-live="polite">
        {run.isPending && <p role="status">{t("endpointTest.running")}</p>}
        {run.isError && <ProblemMessage error={run.error} message="endpointTest.error" />}
        {run.isSuccess && (
          <>
            <p role="status">
              <span aria-hidden="true">{run.data.ok ? "✓ " : "✗ "}</span>
              {t(run.data.ok ? "endpointTest.passed" : "endpointTest.failed", {
                seconds: seconds.format(run.data.durationMs / 1000),
              })}
            </p>
            <ol className="steps" aria-label={t("endpointTest.steps")}>
              {run.data.steps.map((step) => (
                <li key={step.step} className={step.ok ? "step-ok" : "step-failed"}>
                  <span aria-hidden="true" className="step-mark">
                    {step.ok ? "✓" : "✗"}
                  </span>{" "}
                  <strong>{t(`endpointTest.step.${step.step}`)}</strong>
                  {t("endpointTest.colon")}
                  {t(step.ok ? "endpointTest.stepPassed" : "endpointTest.stepFailed")}{" "}
                  <span className="hint">({milliseconds.format(step.durationMs)})</span>
                  {facts(step).map((fact) => (
                    <div key={fact}>{fact}</div>
                  ))}
                  {!step.ok && (
                    <div>
                      {step.message !== undefined && <span lang="en">{step.message}</span>}{" "}
                      {step.code !== undefined && <code>{step.code}</code>}
                    </div>
                  )}
                </li>
              ))}
            </ol>
          </>
        )}
      </div>
    </section>
  );
}
