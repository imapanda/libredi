import { ApiError } from "@libredi/api-client";
import type { Components } from "@libredi/contracts/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import { useI18n } from "../i18n/i18n.tsx";
import { PageHeading } from "../PageHeading.tsx";
import { ProblemMessage } from "../ProblemMessage.tsx";
import { compareFlows, type DiffField, sameMessage } from "../promotion.ts";
import { roleAllows, useMe, useSession } from "../session.tsx";

type Report = Components["schemas"]["PromotionReport"];

/** The difference between a test flow and production, then its promotion through the fixtures. */
export function PromotionPage() {
  const { t } = useI18n();
  const { api } = useSession();
  const admin = roleAllows(useMe().role, "admin");
  const { id } = useParams({ from: "/flows/$id/promotion" });
  const queryClient = useQueryClient();
  const testFlows = useQuery({
    queryKey: ["flows", "test"],
    queryFn: () => api.listFlows({ params: { environment: "test" } }),
  });
  const productionFlows = useQuery({
    queryKey: ["flows", "production"],
    queryFn: () => api.listFlows({ params: { environment: "production" } }),
  });
  const testEndpoints = useQuery({
    queryKey: ["endpoints", "test"],
    queryFn: () => api.listEndpoints({ params: { environment: "test" } }),
  });
  const productionEndpoints = useQuery({
    queryKey: ["endpoints", "production"],
    queryFn: () => api.listEndpoints({ params: { environment: "production" } }),
  });
  const mappings = useQuery({ queryKey: ["mappings"], queryFn: () => api.listMappings() });
  const promote = useMutation({
    mutationFn: () => api.promoteFlow({ params: { environment: "test", id } }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["flows"] }),
  });

  const all = [testFlows, productionFlows, testEndpoints, productionEndpoints, mappings];
  const failed = all.find((result) => result.isError);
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
  const production = productionFlows.data?.items.find((candidate) => sameMessage(candidate, flow));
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
            : t("promotion.changes", { count: String(changes) })}
      </p>
      <table>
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
          {rows.map((row) => (
            <tr key={row.field} className={row.changed ? "changed" : undefined}>
              <th scope="row">{t(`promotion.field.${row.field satisfies DiffField}`)}</th>
              <td>
                {row.production === undefined ? (
                  t("promotion.absent")
                ) : (
                  <code>{row.production}</code>
                )}
              </td>
              <td>
                <code>{row.test}</code>
              </td>
              <td>{t(row.changed ? "promotion.changed" : "promotion.same")}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="hint">{t("promotion.gateHint")}</p>
      {admin && (
        <button
          type="button"
          disabled={promote.isPending}
          onClick={() => {
            if (globalThis.confirm(t("promotion.confirm", { name: flow.name }))) promote.mutate();
          }}
        >
          {t("flows.promote")}
        </button>
      )}
      <div aria-live="polite">
        {promote.isSuccess && <p role="status">{t("flows.promoted")}</p>}
        {refused !== undefined && <PromotionRefusal report={refused} />}
        {promote.isError && refused === undefined && (
          <ProblemMessage error={promote.error} message="flows.promoteError" />
        )}
      </div>
    </section>
  );
}

/** Why a promotion was refused, in the terms of the report. */
function PromotionRefusal({ report }: { report: Report }) {
  const { t } = useI18n();
  return (
    <div role="alert">
      <p>{t("flows.refused")}</p>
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
