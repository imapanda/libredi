import type { Components } from "@libredi/contracts/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useId, useState } from "react";
import type { EnvironmentKey } from "../EnvironmentSelect.tsx";
import { useI18n } from "../i18n/i18n.tsx";
import { ProblemMessage } from "../ProblemMessage.tsx";
import { useSession } from "../session.tsx";

type Numbering = Components["schemas"]["InterchangeNumbering"];

/** The reference as the api writes it; undefined when the fields make none (14 characters at most). */
export function referenceOf(prefix: string, width: number, next: string): string | undefined {
  const digits = next.replace(/^0+/, "");
  if (!/^[A-Z0-9]{0,8}$/.test(prefix) || !/^[0-9]+$/.test(digits)) return undefined;
  if (width > 0 && digits.length > width) return undefined;
  const reference = prefix + digits.padStart(width, "0");
  return reference.length > 14 ? undefined : reference;
}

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
    queryKey: ["partner-numbering", environment, partner.id],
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
 * On the promotion page, that the interchanges to the partner would start at number 1 in production:
 * a promoted flow runs at once, so the numbers are set before.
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
    queryKey: ["partner-numbering", "production", partnerId],
    queryFn: () =>
      api.getPartnerNumbering({ params: { environment: "production", id: partnerId as string } }),
    enabled: partnerId !== undefined,
  });
  if (partnerId !== undefined && numbering.data?.state !== "unset") return null;
  return <p className="hint">{t("promotion.numbersUnset", { name })}</p>;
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
  /** The number the field was filled with: it is sent only when someone changed it. */
  const [shown, setShown] = useState(numbering.next);
  const [prefix, setPrefix] = useState(numbering.prefix);
  const [width, setWidth] = useState(String(numbering.width));
  const [next, setNext] = useState(String(numbering.next));
  const reference = referenceOf(prefix, Number(width), next);

  const save = useMutation({
    mutationFn: () =>
      api.setPartnerNumbering({
        params,
        body: {
          prefix,
          width: Number(width),
          ...(Number(next) === shown ? {} : { next: Number(next) }),
        },
      }),
    onSuccess: (saved) => {
      queryClient.setQueryData(["partner-numbering", params.environment, params.id], saved);
      setShown(saved.next);
      setNext(String(saved.next));
    },
  });
  const change = (set: (value: string) => void) => (value: string) => {
    save.reset();
    set(value);
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (reference !== undefined) save.mutate();
  };

  return (
    <form onSubmit={submit} aria-label={t("numbering.form")}>
      <p>{t(`numbering.state.${numbering.state}`)}</p>
      <label htmlFor={`${id}-next`}>{t("numbering.next")}</label>
      <input
        id={`${id}-next`}
        required
        inputMode="numeric"
        pattern="[0-9]{1,14}"
        value={next}
        onChange={(event) => change(setNext)(event.target.value.trim())}
      />
      <label htmlFor={`${id}-prefix`}>{t("numbering.prefix")}</label>
      <input
        id={`${id}-prefix`}
        maxLength={8}
        pattern="[A-Z0-9]*"
        aria-describedby={`${id}-prefix-hint`}
        value={prefix}
        onChange={(event) => change(setPrefix)(event.target.value.trim().toUpperCase())}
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
        onChange={(event) => change(setWidth)(event.target.value)}
      />
      <p className="hint" id={`${id}-width-hint`}>
        {t("numbering.widthHint")}
      </p>
      <p role="status">
        {reference === undefined ? (
          t("numbering.none")
        ) : (
          <>
            {t(save.isSuccess ? "numbering.saved" : "numbering.preview")} <code>{reference}</code>
          </>
        )}
      </p>
      {save.isError && <ProblemMessage error={save.error} message="numbering.saveError" />}
      <button type="submit" disabled={save.isPending || reference === undefined}>
        {t("numbering.save")}
      </button>
    </form>
  );
}
