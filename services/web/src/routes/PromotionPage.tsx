import { ApiError } from "@libredi/api-client";
import type { Components } from "@libredi/contracts/api";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import { Fragment, type ReactNode, useId, useMemo, useState } from "react";
import { BusyButton, useFocusNext } from "../focus.tsx";
import { useI18n } from "../i18n/i18n.tsx";
import { PageHeading } from "../PageHeading.tsx";
import { ProblemMessage } from "../ProblemMessage.tsx";
import {
  compareFlows,
  compareMappingFields,
  compareMappingParts,
  type DiffRow,
  type PartChange,
  sameMessage,
} from "../promotion.ts";
import { isUnknownOutcome } from "../retry.ts";
import { roleAllows, useMe, useSession } from "../session.tsx";
import { SLOW_CALL } from "../slow-calls.ts";
import { UnsetNumbers } from "./PartnerNumbering.tsx";

type Report = Components["schemas"]["PromotionReport"];

/** The difference between a test flow and production, then its promotion through the fixtures. */
export function PromotionPage() {
  const { t } = useI18n();
  const { api } = useSession();
  const me = useMe();
  const admin = roleAllows(me.role, "admin");
  // A promotion changes production: the api refuses it to a token without production (#274).
  const hasProduction = me.environments.includes("production");
  const { id } = useParams({ from: "/flows/$id/promotion" });
  const queryClient = useQueryClient();
  const testFlows = useQuery({
    queryKey: ["flows", "test"],
    queryFn: () => api.listFlows({ params: { environment: "test" } }),
  });
  const productionFlows = useQuery({
    queryKey: ["flows", "production"],
    queryFn: () => api.listFlows({ params: { environment: "production" } }),
    enabled: hasProduction,
  });
  const testEndpoints = useQuery({
    queryKey: ["endpoints", "test"],
    queryFn: () => api.listEndpoints({ params: { environment: "test" } }),
  });
  const productionEndpoints = useQuery({
    queryKey: ["endpoints", "production"],
    queryFn: () => api.listEndpoints({ params: { environment: "production" } }),
    enabled: hasProduction,
  });
  const mappings = useQuery({ queryKey: ["mappings"], queryFn: () => api.listMappings() });
  // Partners belong to one environment: flows are matched by the name of their partner.
  const testPartners = useQuery({
    queryKey: ["partners", "test"],
    queryFn: () => api.listPartners({ params: { environment: "test" } }),
  });
  const productionPartners = useQuery({
    queryKey: ["partners", "production"],
    queryFn: () => api.listPartners({ params: { environment: "production" } }),
    enabled: hasProduction,
  });
  const names = useMemo(
    () =>
      new Map(
        [testPartners.data, productionPartners.data].flatMap((data) =>
          (data?.items ?? []).map(({ id: of, name }) => [of, name] as const),
        ),
      ),
    [testPartners.data, productionPartners.data],
  );
  const partnerName = (flow: { partnerId: string }) => names.get(flow.partnerId) ?? flow.partnerId;
  const all = [
    testFlows,
    productionFlows,
    testEndpoints,
    productionEndpoints,
    mappings,
    testPartners,
    productionPartners,
  ];
  // The gate of the promotion, run by the api without promoting: admins see it at once. What the
  // page compares is read again once the api answered: it is never older than the report, and the
  // api refuses the promotion (409) when anything changed after the report.
  const check = useQuery({
    queryKey: ["promotion-check", id],
    queryFn: async () => {
      const report = await api.checkFlowPromotion(
        { params: { environment: "test", id } },
        SLOW_CALL,
      );
      await Promise.all(
        [["flows"], ["endpoints"], ["partners"], ["mappings"]].map((queryKey) =>
          queryClient.refetchQueries({ queryKey, type: "active" }, { throwOnError: true }),
        ),
      );
      return report;
    },
    enabled: admin && all.every((result) => result.data !== undefined),
    retry: false,
  });
  const flowInTest = testFlows.data?.items.find((candidate) => candidate.id === id);
  const flowInProduction =
    flowInTest === undefined
      ? undefined
      : productionFlows.data?.items.find((candidate) =>
          sameMessage(candidate, flowInTest, partnerName),
        );
  // The documents of the mapping versions on both sides, to compare their fields.
  const steps = (flowInTest?.mappings ?? []).map((step) => ({
    step,
    before: flowInProduction?.mappings.find((other) => other.mappingId === step.mappingId),
  }));
  const wanted = steps.flatMap(({ step, before }) => [
    step,
    ...(before === undefined ? [] : [before]),
  ]);
  const versions = useQueries({
    queries: wanted.map(({ mappingId, version }) => ({
      queryKey: ["mapping-version", mappingId, version],
      queryFn: () => api.getMappingVersion({ params: { id: mappingId, version: String(version) } }),
      staleTime: Number.POSITIVE_INFINITY,
    })),
  });
  const versionOf = (of: { readonly mappingId: string; readonly version: number }) =>
    versions[wanted.findIndex((w) => w.mappingId === of.mappingId && w.version === of.version)];
  // Nothing is promoted that could not be compared (#688).
  const compared = versions.every((result) => result.isSuccess);
  const promote = useMutation({
    // The promotion of the report on the page, and of nothing else: 409 when it changed since.
    mutationFn: (reviewed: string) =>
      api.promoteFlow({ params: { environment: "test", id }, body: { reviewed } }, SLOW_CALL),
    // Also when no answer came: the comparison then says whether production has it, and the check
    // reads again what there is to review. Not waited for: the outcome comes first.
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["flows"] });
      void queryClient.invalidateQueries({ queryKey: ["promotion-check", id] });
    },
  });

  const failed = all.find((result) => result.isError);
  // Without production, nothing can be compared or promoted: say why rather than fail.
  if (!hasProduction) {
    return (
      <section>
        <PageHeading title="promotion.title" />
        <p role="alert">{t("promotion.needsProduction")}</p>
        <Link to="/flows">{t("promotion.back")}</Link>
      </section>
    );
  }
  if (failed !== undefined)
    return <ProblemMessage error={failed.error} message="promotion.error" />;
  if (all.some((result) => result.isPending)) return <p role="status">{t("promotion.loading")}</p>;

  const flow = testFlows.data?.items.find((candidate) => candidate.id === id);
  if (flow === undefined) {
    return (
      <section>
        <PageHeading title="promotion.title" />
        <p role="alert">{t("promotion.notFound")}</p>
        <Link to="/flows">{t("promotion.back")}</Link>
      </section>
    );
  }
  const production = productionFlows.data?.items.find((candidate) =>
    sameMessage(candidate, flow, partnerName),
  );
  const productionPartner = (productionPartners.data?.items ?? []).find(
    (partner) => partner.name === partnerName(flow),
  );
  const rows = compareFlows(flow, production, {
    testEndpoints: testEndpoints.data?.items ?? [],
    productionEndpoints: productionEndpoints.data?.items ?? [],
    mappings: mappings.data?.items ?? [],
    none: t("promotion.none"),
    yes: t("promotion.yes"),
    no: t("promotion.no"),
  });
  const changes = rows.filter((row) => row.changed).length;
  const refused =
    promote.error instanceof ApiError && promote.error.status === 422
      ? (promote.error.problem?.["promotion"] as Report | undefined)
      : undefined;

  return (
    <section>
      <PageHeading title="promotion.title">
        {t("promotion.heading", { name: flow.name })}
      </PageHeading>
      <p>
        <Link to="/flows">{t("promotion.back")}</Link>
      </p>
      <p>
        {production === undefined
          ? t("promotion.newInProduction")
          : changes === 0
            ? t("promotion.noChange")
            : t("promotion.changes", { count: changes })}
      </p>
      {!flow.enabled && production === undefined && (
        <p className="hint">{t("promotion.disabled")}</p>
      )}
      {productionPartner === undefined && (
        <p className="hint">{t("promotion.partnerCopied", { name: partnerName(flow) })}</p>
      )}
      <UnsetNumbers name={partnerName(flow)} partnerId={productionPartner?.id} />
      <FlowChanges rows={rows} />
      <h2>{t("promotion.fieldsTitle")}</h2>
      {steps.map(({ step, before }) => {
        const name =
          mappings.data?.items.find((m) => m.id === step.mappingId)?.name ?? step.mappingId;
        const both = [versionOf(step), ...(before === undefined ? [] : [versionOf(before)])];
        const missing = both.find((version) => version?.isError);
        if (missing !== undefined) {
          return (
            <Fragment key={step.mappingId}>
              <p>{t("promotion.fieldsOf", { name })}</p>
              <ProblemMessage error={missing.error} message="promotion.versionError" />
            </Fragment>
          );
        }
        const [after, old] = both.map((version) => version?.data?.document);
        if (after === undefined || (before !== undefined && old === undefined)) {
          return (
            <p key={step.mappingId} role="status">
              {t("promotion.fieldsLoading", { name })}
            </p>
          );
        }
        const changes = compareMappingFields(old, after);
        // All of a mapping that production's flow does not have is new, its tables included.
        const parts = compareMappingParts(old ?? {}, after);
        return (
          <section key={step.mappingId} aria-label={t("promotion.fieldsOf", { name })}>
            <h3>
              {t("promotion.fieldsOf", { name })}{" "}
              {before === undefined
                ? t("promotion.versionNew", { version: String(step.version) })
                : t("promotion.versionFromTo", {
                    from: String(before.version),
                    to: String(step.version),
                  })}
            </h3>
            {changes.length === 0 ? (
              <p>{t(parts.length === 0 ? "promotion.allSame" : "promotion.fieldsSame")}</p>
            ) : (
              <table className="compare">
                <caption className="visually-hidden">{t("promotion.fieldsOf", { name })}</caption>
                <thead>
                  <tr>
                    <th scope="col">{t("promotion.column.outputField")}</th>
                    <th scope="col">{t("promotion.column.change")}</th>
                    <th scope="col">{t("promotion.column.production")}</th>
                    <th scope="col">{t("promotion.column.test")}</th>
                    <th scope="col">{t("promotion.column.confidence")}</th>
                  </tr>
                </thead>
                <tbody>
                  {changes.map((change) => (
                    <tr
                      key={change.path}
                      className={change.confidenceAfter === "low" ? "changed" : undefined}
                    >
                      <th scope="row">
                        <code>{change.path}</code>
                      </th>
                      <td>{t(`promotion.change.${change.change}`)}</td>
                      <td>
                        {change.before !== undefined && (
                          <Value
                            text={change.before}
                            of={`${change.path}, ${t("promotion.column.production")}`}
                          />
                        )}
                      </td>
                      <td>
                        {change.after !== undefined && (
                          <Value
                            text={change.after}
                            of={`${change.path}, ${t("promotion.column.test")}`}
                          />
                        )}
                      </td>
                      <td>
                        {change.confidenceBefore === change.confidenceAfter
                          ? t(`promotion.confidence.${change.confidenceAfter ?? "unset"}`)
                          : `${t(`promotion.confidence.${change.confidenceBefore ?? "unset"}`)} → ${t(
                              `promotion.confidence.${change.confidenceAfter ?? "unset"}`,
                            )}`}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <PartChanges name={name} parts={parts} />
          </section>
        );
      })}

      <h2>{t("promotion.checkTitle")}</h2>
      <p className="hint">{t("promotion.gateHint")}</p>
      {admin && (
        <div aria-live="polite">
          {check.isFetching ? (
            <p role="status">{t("promotion.checking")}</p>
          ) : check.isError ? (
            <ProblemMessage error={check.error} message="promotion.checkError" />
          ) : check.data?.passed ? (
            <div role="status">
              <p>{t("promotion.checkPassed")}</p>
              {check.data.warnings.length > 0 && (
                <>
                  <p>{t("promotion.checkWarnings")}</p>
                  <ul lang="en">
                    {check.data.warnings.map((warning) => (
                      <li key={warning}>{warning}</li>
                    ))}
                  </ul>
                </>
              )}
            </div>
          ) : check.data !== undefined ? (
            <PromotionRefusal report={check.data} title="promotion.checkFailed" />
          ) : null}
          <BusyButton
            className="secondary"
            busy={check.isFetching}
            onClick={() => void check.refetch()}
          >
            {t("promotion.checkAgain")}
          </BusyButton>
        </div>
      )}
      {admin && (
        <BusyButton
          busy={promote.isPending || check.isFetching}
          disabled={check.data?.passed !== true || !compared}
          onClick={() => {
            const reviewed = check.data?.digest;
            // The one that production has keeps its own state (#736), and the report says so.
            const question =
              flow.enabled || production !== undefined
                ? "promotion.confirm"
                : "promotion.confirmDisabled";
            if (reviewed !== undefined && globalThis.confirm(t(question, { name: flow.name }))) {
              promote.mutate(reviewed);
            }
          }}
        >
          {t("flows.promote")}
        </BusyButton>
      )}
      <div aria-live="polite">
        {promote.isPending && <p role="status">{t("promotion.promoting")}</p>}
        {promote.isSuccess && (
          <p role="status">
            {t(promote.data.flow.enabled ? "flows.promoted" : "flows.promotedDisabled")}
          </p>
        )}
        {refused !== undefined && <PromotionRefusal report={refused} />}
        {promote.isError && refused === undefined && (
          <ProblemMessage
            error={promote.error}
            message={isUnknownOutcome(promote.error) ? "promotion.unknown" : "flows.promoteError"}
          />
        )}
      </div>
    </section>
  );
}

/** What fits a cell: a longer value, such as all the settings of a flow, is shown when asked. */
const SHORT = 200;

/** A value of one side of the comparison; `of` says which, where a button is read out of its table. */
function Value({ text, of }: { text: string | undefined; of: string }) {
  const { t } = useI18n();
  if (text === undefined) return t("promotion.absent");
  if (text.length <= SHORT) return <code>{text}</code>;
  return (
    <details>
      <summary>
        {t("promotion.show")}
        <span className="visually-hidden">{` ${of}`}</span>
      </summary>
      <code>{text}</code>
    </details>
  );
}

/** Shown at first: a lookup table may have thousands of entries. */
const MOST_PARTS = 200;

/**
 * The first changes of a list, and the button for the others: whoever promotes can see all that
 * differs, and the button to promote stays in reach.
 */
function useFirst<T>(changes: readonly T[]): {
  readonly shown: readonly T[];
  readonly more: ReactNode;
} {
  const { t } = useI18n();
  const id = useId();
  const focusNext = useFocusNext();
  const [all, setAll] = useState(false);
  const count = changes.length;
  if (count <= MOST_PARTS) return { shown: changes, more: null };
  return {
    shown: all ? changes : changes.slice(0, MOST_PARTS),
    more: (
      <>
        <p id={id} tabIndex={-1}>
          {t(all ? "promotion.partsAll" : "promotion.partsMore", { shown: MOST_PARTS, count })}
        </p>
        {!all && (
          <button
            type="button"
            className="secondary"
            onClick={() => {
              setAll(true);
              // The button goes: the focus goes to the count.
              focusNext(id);
            }}
          >
            {t("promotion.partsShowAll", { count })}
          </button>
        )}
      </>
    ),
  };
}

/** The fields of the flow on both sides, and each of its settings that changes. */
function FlowChanges({ rows }: { rows: readonly DiffRow[] }) {
  const { t } = useI18n();
  const { shown, more } = useFirst(rows);
  const nameOf = (row: DiffRow) =>
    [t(`promotion.field.${row.field}`), ...(row.path === undefined ? [] : [row.path])].join(" ");
  return (
    <>
      <table className="compare">
        <caption className="visually-hidden">{t("promotion.diffCaption")}</caption>
        <thead>
          <tr>
            <th scope="col">{t("promotion.column.field")}</th>
            <th scope="col">{t("promotion.column.production")}</th>
            <th scope="col">{t("promotion.column.test")}</th>
            <th scope="col">{t("promotion.column.change")}</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((row) => (
            <tr
              key={`${row.field}-${row.path ?? ""}`}
              className={row.changed ? "changed" : undefined}
            >
              <th scope="row">
                {t(`promotion.field.${row.field}`)}
                {row.path !== undefined && (
                  <>
                    {" "}
                    <code>{row.path}</code>
                  </>
                )}
              </th>
              <td>
                <Value
                  text={row.production}
                  of={`${nameOf(row)}, ${t("promotion.column.production")}`}
                />
              </td>
              <td>
                <Value text={row.test} of={`${nameOf(row)}, ${t("promotion.column.test")}`} />
              </td>
              <td>{t(row.changed ? "promotion.changed" : "promotion.same")}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {more}
    </>
  );
}

/** What changes in a mapping besides its fields: its tables, its fixtures, the rest. */
function PartChanges({ name, parts }: { name: string; parts: readonly PartChange[] }) {
  const { t } = useI18n();
  const { shown, more } = useFirst(parts);
  if (parts.length === 0) return null;
  return (
    <>
      <table className="compare">
        <caption className="visually-hidden">{t("promotion.partsOf", { name })}</caption>
        <thead>
          <tr>
            <th scope="col">{t("promotion.column.part")}</th>
            <th scope="col">{t("partners.column.name")}</th>
            <th scope="col">{t("promotion.column.change")}</th>
            <th scope="col">{t("promotion.column.production")}</th>
            <th scope="col">{t("promotion.column.test")}</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((change) => (
            <tr key={`${change.part}-${change.name}`}>
              <td>{t(`promotion.part.${change.part}`)}</td>
              <th scope="row">
                <code>{change.name}</code>
              </th>
              <td>{t(`promotion.change.${change.change}`)}</td>
              <td>
                {change.before !== undefined && (
                  <Value
                    text={change.before}
                    of={`${change.name}, ${t("promotion.column.production")}`}
                  />
                )}
              </td>
              <td>
                {change.after !== undefined && (
                  <Value text={change.after} of={`${change.name}, ${t("promotion.column.test")}`} />
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {more}
    </>
  );
}

/** Why a promotion was, or would be, refused, in the terms of the report. */
function PromotionRefusal({
  report,
  title = "flows.refused",
}: {
  report: Report;
  title?: "flows.refused" | "promotion.checkFailed";
}) {
  const { t } = useI18n();
  return (
    <div role="alert">
      <p>{t(title)}</p>
      <ul>
        {report.mappings.flatMap((check) => [
          ...check.fixtures
            .filter((fixture) => !fixture.passed)
            .map((fixture) => (
              <li key={`${check.mappingId}-${fixture.name}`}>
                {t("flows.fixtureFailed", { mapping: check.name, fixture: fixture.name })}
                <ul lang="en">
                  {[...fixture.differences, ...(fixture.error === null ? [] : [fixture.error])].map(
                    (line) => (
                      <li key={line}>
                        <code>{line}</code>
                      </li>
                    ),
                  )}
                </ul>
              </li>
            )),
          ...(check.lowConfidence.length === 0
            ? []
            : [
                <li key={`${check.mappingId}-low`}>
                  {t("flows.lowConfidence", {
                    mapping: check.name,
                    fields: check.lowConfidence.join(", "),
                  })}
                </li>,
              ]),
        ])}
        {report.problems.map((problem) => (
          <li key={problem} lang="en">
            {problem}
          </li>
        ))}
      </ul>
    </div>
  );
}
