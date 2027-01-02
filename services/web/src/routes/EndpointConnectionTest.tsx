import type { Components } from "@libredi/contracts/api";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import type { EnvironmentKey } from "../EnvironmentSelect.tsx";
import { MissingForTest } from "../features/endpoints/EndpointForm.tsx";
import { useI18n } from "../i18n/i18n.tsx";
import { ProblemMessage } from "../ProblemMessage.tsx";
import { useSession } from "../session.tsx";

type Endpoint = Components["schemas"]["Endpoint"];
type Step = Components["schemas"]["EndpointTestStep"];

/** Kinds the connectors can reach; the SFTP gateway's folders and AS2 are not tested. */
export const TESTABLE_KINDS: readonly Endpoint["kind"][] = [
  "sftp-remote",
  "ftp-remote",
  "local-folder",
  "http-webhook",
  "mailbox",
];
/** Kinds whose folder the test may write to. */
const WRITABLE_KINDS: readonly Endpoint["kind"][] = ["sftp-remote", "ftp-remote", "local-folder"];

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
  const heading = useRef<HTMLHeadingElement>(null);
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

  // The panel opens on its heading, so that a keyboard or screen reader user lands in it.
  useEffect(() => {
    heading.current?.focus();
  }, []);

  const facts = (step: Step): string[] => [
    ...(step.daysLeft === undefined || step.certificateNotAfter === undefined
      ? []
      : [
          t("endpointTest.certificate", {
            date: dates.format(new Date(step.certificateNotAfter)),
            days: String(step.daysLeft),
          }),
        ]),
    ...(step.hostKeyFingerprint === undefined
      ? []
      : [t("endpointTest.hostKey", { fingerprint: step.hostKeyFingerprint })]),
    ...(step.fileCount === undefined
      ? []
      : [t("endpointTest.fileCount", { count: String(step.fileCount) })]),
  ];

  return (
    <section aria-labelledby={`${id}-title`} className="panel">
      <h2 id={`${id}-title`} ref={heading} tabIndex={-1}>
        {t("endpointTest.title", { name: endpoint.name })}
      </h2>
      <p className="hint">{t("endpointTest.hint")}</p>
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
        <button type="button" disabled={run.isPending} onClick={() => run.mutate()}>
          {t(run.isPending ? "endpointTest.running" : "endpointTest.run")}
        </button>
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
                seconds: (run.data.durationMs / 1000).toFixed(1),
              })}
            </p>
            <ol className="steps" aria-label={t("endpointTest.steps")}>
              {run.data.steps.map((step) => (
                <li key={step.step} className={step.ok ? "step-ok" : "step-failed"}>
                  <span aria-hidden="true" className="step-mark">
                    {step.ok ? "✓" : "✗"}
                  </span>{" "}
                  <strong>{t(`endpointTest.step.${step.step}`)}</strong>
                  {": "}
                  {t(step.ok ? "endpointTest.stepPassed" : "endpointTest.stepFailed")}{" "}
                  <span className="hint">({step.durationMs} ms)</span>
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
