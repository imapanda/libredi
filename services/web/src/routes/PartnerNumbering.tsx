import type { Components } from "@libredi/contracts/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useId, useState } from "react";
import type { EnvironmentKey } from "../EnvironmentSelect.tsx";
import { useI18n } from "../i18n/i18n.tsx";
import { ProblemMessage } from "../ProblemMessage.tsx";
import { useSession } from "../session.tsx";

type Numbering = Components["schemas"]["InterchangeNumbering"];

/** At most 14 characters (an..14 in EDIFACT). */
const REFERENCE_LENGTH = 14;

/** The reference that the fields make, as the api writes it, or why they make none. */
export function referenceOf(
  prefix: string,
  width: number,
  next: string,
):
  | { reference: string }
  | { problem: `numbering.problem.${"prefix" | "number" | "digits" | "length"}` } {
  const digits = next.replace(/^0+/, "");
  if (!/^[A-Z0-9]{0,8}$/.test(prefix)) return { problem: "numbering.problem.prefix" };
  if (!/^[0-9]+$/.test(digits)) return { problem: "numbering.problem.number" };
  if (width > 0 && digits.length > width) return { problem: "numbering.problem.digits" };
  const reference = prefix + digits.padStart(width, "0");
  return reference.length > REFERENCE_LENGTH
    ? { problem: "numbering.problem.length" }
    : { reference };
}

const numberingKey = (environment: EnvironmentKey, partner: string | undefined) => [
  "partner-numbering",
  environment,
  partner,
];

/**
 * How the interchanges to a partner are numbered, for an administrator: seen before the first one
 * leaves, and set to go on from the numbers of another EDI provider (#784).
 */
export function PartnerNumbering({
  environment,
  partner,
}: {
  environment: EnvironmentKey;
  partner: Pick<Components["schemas"]["Partner"], "id" | "name">;
}) {
  const { t } = useI18n();
  const { api } = useSession();
  const id = useId();
  const params = { environment, id: partner.id };
  const numbering = useQuery({
    queryKey: numberingKey(environment, partner.id),
    queryFn: () => api.getPartnerNumbering({ params }),
  });
  return (
    <section aria-labelledby={`${id}-title`} className="panel">
      <h2 id={`${id}-title`}>{t("numbering.title", { name: partner.name })}</h2>
      <p className="hint">{t("numbering.hint")}</p>
      {numbering.isPending ? (
        <p role="status">{t("numbering.loading")}</p>
      ) : numbering.data === undefined ? (
        <ProblemMessage error={numbering.error} message="numbering.error" />
      ) : (
        <NumberingForm params={params} numbering={numbering.data} />
      )}
    </section>
  );
}

/**
 * On the promotion page, that the interchanges to the partner would start at number 1 in production,
 * or that nobody can tell: a promoted flow runs at once, so the numbers are set before.
 */
export function UnsetNumbers({
  name,
  partnerId,
}: {
  name: string;
  /** The partner of production; undefined when the promotion creates it. */
  partnerId: string | undefined;
}) {
  const { t } = useI18n();
  const { api } = useSession();
  const numbering = useQuery({
    queryKey: numberingKey("production", partnerId),
    queryFn: () =>
      api.getPartnerNumbering({ params: { environment: "production", id: partnerId as string } }),
    enabled: partnerId !== undefined,
  });
  const unset = partnerId === undefined || numbering.data?.state === "unset";
  return (
    <>
      {/* There before the answer, so that the notice is read out when it comes. */}
      <div role="status">
        {unset && <p className="hint">{t("promotion.numbersUnset", { name })}</p>}
      </div>
      {numbering.isError && numbering.data === undefined && (
        <ProblemMessage error={numbering.error} message="promotion.numbersError" />
      )}
    </>
  );
}

function NumberingForm({
  params,
  numbering,
}: {
  params: { environment: EnvironmentKey; id: string };
  numbering: Numbering;
}) {
  const { t } = useI18n();
  const { api } = useSession();
  const queryClient = useQueryClient();
  const id = useId();
  /** What someone typed; a field left alone follows the api, whose next number moves. */
  const [typed, setTyped] = useState<{ prefix?: string; width?: string; next?: string }>({});
  const prefix = typed.prefix ?? numbering.prefix;
  const width = typed.width ?? String(numbering.width);
  const next = typed.next ?? String(numbering.next);
  const made = referenceOf(prefix, Number(width), next);

  const save = useMutation({
    mutationFn: () =>
      api.setPartnerNumbering({
        params,
        body: {
          prefix,
          width: Number(width),
          // Sent when someone chose it: the one shown may be behind by now.
          ...(typed.next === undefined && numbering.state !== "unset"
            ? {}
            : { next: Number(next) }),
        },
      }),
    onSuccess: (saved) => {
      queryClient.setQueryData(numberingKey(params.environment, params.id), saved);
      setTyped({});
    },
  });
  const change = (patch: typeof typed) => {
    save.reset();
    setTyped((current) => ({ ...current, ...patch }));
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if ("reference" in made) save.mutate();
  };

  return (
    <form onSubmit={submit}>
      <p>{t(`numbering.state.${numbering.state}`)}</p>
      <label htmlFor={`${id}-prefix`}>{t("numbering.prefix")}</label>
      <input
        id={`${id}-prefix`}
        maxLength={8}
        aria-describedby={`${id}-prefix-hint`}
        value={prefix}
        onChange={(event) => change({ prefix: event.target.value.trim().toUpperCase() })}
      />
      <p className="hint" id={`${id}-prefix-hint`}>
        {t("numbering.prefixHint")}
      </p>
      <label htmlFor={`${id}-width`}>{t("numbering.width")}</label>
      <input
        id={`${id}-width`}
        type="number"
        required
        min={0}
        max={14}
        aria-describedby={`${id}-width-hint`}
        value={width}
        onChange={(event) => change({ width: event.target.value })}
      />
      <p className="hint" id={`${id}-width-hint`}>
        {t("numbering.widthHint")}
      </p>
      <label htmlFor={`${id}-next`}>{t("numbering.next")}</label>
      <input
        id={`${id}-next`}
        required
        inputMode="numeric"
        maxLength={14}
        aria-describedby={`${id}-next-hint`}
        value={next}
        onChange={(event) => change({ next: event.target.value.trim() })}
      />
      <p className="hint" id={`${id}-next-hint`}>
        {t("numbering.nextHint")}
      </p>
      {/* Not a live region, which would read out every key: the button says it. */}
      <p id={`${id}-reference`}>
        {"problem" in made ? (
          t(made.problem)
        ) : (
          <>
            {t("numbering.preview")} <code>{made.reference}</code>
          </>
        )}
      </p>
      <button
        type="submit"
        aria-describedby={`${id}-reference`}
        disabled={save.isPending || "problem" in made}
      >
        {t("numbering.save")}
      </button>
      <p role="status">{save.isSuccess && t("numbering.saved")}</p>
      {save.isError && <ProblemMessage error={save.error} message="numbering.saveError" />}
    </form>
  );
}
