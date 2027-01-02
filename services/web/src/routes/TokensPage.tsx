import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useId, useState } from "react";
import { BusyButton, useFocusNext, useFocusOnOpen } from "../focus.tsx";
import { useI18n } from "../i18n/i18n.tsx";
import { PageHeading } from "../PageHeading.tsx";
import { ProblemMessage, StaleNotice } from "../ProblemMessage.tsx";
import { type ApiToken, type Role, roleAllows, useMe, useSession } from "../session.tsx";

type Environment = ApiToken["environments"][number];
const ALL_ENVIRONMENTS: readonly Environment[] = ["test", "production"];

const ROLES: readonly Role[] = ["viewer", "operator", "admin"];

/** How many days a token was made for, which the one that replaces it gets too. */
function lifetime({ createdAt, expiresAt }: ApiToken): number {
  if (expiresAt === null) return 90;
  const days = Math.round((Date.parse(expiresAt) - Date.parse(createdAt)) / 86_400_000);
  return Math.min(Math.max(days, 1), 3_650);
}

function status(token: ApiToken, now: number): "active" | "retiring" | "revoked" | "expired" {
  if (token.revokedAt !== null) return "revoked";
  if (token.expiresAt !== null && Date.parse(token.expiresAt) <= now) return "expired";
  // Replaced by a rotation: it works until retiresAt, which the console says.
  if (token.retiresAt !== null) return "retiring";
  return "active";
}

export function TokensPage() {
  const { t } = useI18n();
  const me = useMe();
  if (!roleAllows(me.role, "admin")) {
    return (
      <section>
        <PageHeading title="tokens.title" />
        <p role="alert">{t("tokens.forbidden")}</p>
      </section>
    );
  }
  return <TokensAdmin />;
}

function TokensAdmin() {
  const { t, language } = useI18n();
  const { api } = useSession();
  const queryClient = useQueryClient();
  const me = useMe();
  const tokens = useQuery({ queryKey: ["tokens"], queryFn: () => api.listTokens() });
  const [created, setCreated] = useState<
    { id: string; name: string; secret: string } | undefined
  >();
  const [revoked, setRevoked] = useState<string | undefined>();
  const rowId = useId();
  const focusNext = useFocusNext();
  const dates = new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "short" });
  const now = Date.now();

  // Same name, role and environments, and a day for both to work: a program changes its token
  // without a gap, and nobody has to remember what the old one could do.
  const rotate = useMutation({
    mutationFn: (token: ApiToken) =>
      api.rotateToken({ params: { id: token.id }, body: { expiresInDays: lifetime(token) } }),
    onSuccess: ({ token, secret }) => {
      setRevoked(undefined);
      setCreated({ id: token.id, name: token.name, secret });
      return queryClient.invalidateQueries({ queryKey: ["tokens"] });
    },
  });
  const revoke = useMutation({
    mutationFn: (id: string) => api.revokeToken({ params: { id } }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["tokens"] }),
  });

  return (
    <section>
      <PageHeading title="tokens.title" />
      {/* Announced politely, apart from the interactive block that takes the focus. */}
      <p className="visually-hidden" aria-live="polite">
        {created === undefined ? "" : t("tokens.created.announce", { name: created.name })}
      </p>
      {created !== undefined && (
        <CreatedSecret
          key={created.id}
          secret={created.secret}
          onDismiss={() => {
            setCreated(undefined);
            focusNext(`${rowId}-${created.id}`, `${rowId}-list`);
          }}
        />
      )}
      <CreateTokenForm
        onCreated={(token) => {
          // A new token makes an earlier refusal to revoke stale.
          revoke.reset();
          setRevoked(undefined);
          setCreated(token);
        }}
      />
      <StaleNotice query={tokens} />
      {tokens.isPending ? (
        <p role="status">{t("tokens.loading")}</p>
      ) : tokens.data === undefined ? (
        <ProblemMessage error={tokens.error} message="tokens.error" />
      ) : tokens.data.items.length === 0 ? (
        <p>{t("tokens.empty")}</p>
      ) : (
        <table id={`${rowId}-list`} tabIndex={-1}>
          <caption className="visually-hidden">{t("tokens.title")}</caption>
          <thead>
            <tr>
              <th scope="col">{t("tokens.column.name")}</th>
              <th scope="col">{t("tokens.column.role")}</th>
              <th scope="col">{t("tokens.column.environments")}</th>
              <th scope="col">{t("tokens.column.created")}</th>
              <th scope="col">{t("tokens.column.expires")}</th>
              <th scope="col">{t("tokens.column.status")}</th>
              <th scope="col">{t("tokens.column.actions")}</th>
            </tr>
          </thead>
          <tbody>
            {tokens.data.items.map((token) => {
              const state = status(token, now);
              return (
                <tr key={token.id}>
                  <th scope="row" id={`${rowId}-${token.id}`} tabIndex={-1}>
                    {token.name}
                  </th>
                  <td>
                    {t(`role.${token.role}`)}
                    {token.assistant && `, ${t("tokens.assistant")}`}
                  </td>
                  <td>{token.environments.map((key) => t(`environment.${key}`)).join(", ")}</td>
                  <td>{dates.format(new Date(token.createdAt))}</td>
                  <td>
                    {token.expiresAt === null
                      ? t("tokens.never")
                      : dates.format(new Date(token.expiresAt))}
                  </td>
                  <td>
                    {state === "retiring" && token.retiresAt !== null
                      ? t("tokens.status.retiring", {
                          date: dates.format(new Date(token.retiresAt)),
                        })
                      : t(`tokens.status.${state}`)}
                  </td>
                  <td>
                    {state === "active" && (
                      <>
                        <BusyButton
                          aria-label={t("tokens.rotateLabel", { name: token.name })}
                          busy={rotate.isPending}
                          // A secret is shown once: not before the one on the page was copied.
                          disabled={created !== undefined}
                          onClick={() => {
                            const question = t(
                              token.id === me.id ? "tokens.rotateOwn" : "tokens.rotateConfirm",
                              { name: token.name, days: lifetime(token) },
                            );
                            if (globalThis.confirm(question)) rotate.mutate(token);
                          }}
                        >
                          {t("tokens.rotate")}
                        </BusyButton>{" "}
                      </>
                    )}
                    {(state === "active" || state === "retiring") && (
                      <BusyButton
                        aria-label={t("tokens.revokeLabel", { name: token.name })}
                        busy={revoke.isPending}
                        onClick={() => {
                          if (globalThis.confirm(t("tokens.revokeConfirm", { name: token.name }))) {
                            // The button goes with the life of the token: what was done is said.
                            revoke.mutate(token.id, {
                              onSuccess: () => {
                                setRevoked(token.name);
                                focusNext(`${rowId}-revoked`);
                              },
                            });
                          }
                        }}
                      >
                        {t("tokens.revoke")}
                      </BusyButton>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {revoked !== undefined && (
        <p id={`${rowId}-revoked`} tabIndex={-1}>
          {t("tokens.revoked", { name: revoked })}
        </p>
      )}
      {/* A refused revoke says why (#585): the api's reason, such as the last admin token. */}
      <div aria-live="polite">
        {rotate.isError && <ProblemMessage error={rotate.error} message="tokens.rotateError" />}
        {revoke.isError && <ProblemMessage error={revoke.error} message="tokens.revokeError" />}
      </div>
    </section>
  );
}

function CreateTokenForm({
  onCreated,
}: {
  onCreated: (created: { id: string; name: string; secret: string }) => void;
}) {
  const { t } = useI18n();
  const { api } = useSession();
  const queryClient = useQueryClient();
  const id = useId();
  const [name, setName] = useState("");
  const [role, setRole] = useState<Role>("viewer");
  const [days, setDays] = useState("");
  const [assistant, setAssistant] = useState(false);
  // Test only unless production is ticked: the least access. Only what this token has is offered,
  // and nothing it does not have is sent.
  const mine = useMe().environments;
  const least: Environment[] = mine.includes("test") ? ["test"] : mine.slice(0, 1);
  const [environments, setEnvironments] = useState<Environment[]>(least);

  const create = useMutation({
    mutationFn: () =>
      api.createToken({
        body: {
          name: name.trim(),
          role,
          // One or both: the form refuses none, and the contract types the pair as a tuple.
          environments: environments as ApiToken["environments"],
          ...(assistant ? { assistant } : {}),
          ...(days === "" ? {} : { expiresInDays: Number(days) }),
        },
      }),
    onSuccess: (created) => {
      onCreated({ id: created.token.id, name: created.token.name, secret: created.secret });
      setName("");
      setDays("");
      setAssistant(false);
      setEnvironments(least);
      return queryClient.invalidateQueries({ queryKey: ["tokens"] });
    },
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (environments.length > 0) create.mutate();
  };

  return (
    <form onSubmit={submit} aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>{t("tokens.create.title")}</h2>
      <label htmlFor={`${id}-name`}>{t("tokens.create.name")}</label>
      <input
        id={`${id}-name`}
        required
        maxLength={100}
        value={name}
        onChange={(event) => setName(event.target.value)}
      />
      <label htmlFor={`${id}-role`}>{t("tokens.create.role")}</label>
      <select
        id={`${id}-role`}
        value={role}
        onChange={(event) => setRole(event.target.value as Role)}
      >
        {ROLES.map((value) => (
          <option key={value} value={value}>
            {t(`role.${value}`)}
          </option>
        ))}
      </select>
      <fieldset aria-describedby={`${id}-environments-hint`}>
        <legend>{t("tokens.create.environments")}</legend>
        {ALL_ENVIRONMENTS.filter((key) => mine.includes(key)).map((key) => (
          <label key={key}>
            <input
              type="checkbox"
              checked={environments.includes(key)}
              onChange={(event) =>
                setEnvironments((current) =>
                  ALL_ENVIRONMENTS.filter((other) =>
                    other === key ? event.target.checked : current.includes(other),
                  ),
                )
              }
            />{" "}
            {t(`environment.${key}`)}
          </label>
        ))}
        <p className="hint" id={`${id}-environments-hint`}>
          {t("tokens.create.environmentsHint")}
        </p>
        {environments.length === 0 && <p role="alert">{t("tokens.create.noEnvironment")}</p>}
      </fieldset>
      <label>
        <input
          type="checkbox"
          checked={assistant}
          aria-describedby={`${id}-assistant-hint`}
          onChange={(event) => setAssistant(event.target.checked)}
        />{" "}
        {t("tokens.create.assistant")}
      </label>
      <p className="hint" id={`${id}-assistant-hint`}>
        {t("tokens.create.assistantHint")}
      </p>
      <label htmlFor={`${id}-days`}>{t("tokens.create.expires")}</label>
      <input
        id={`${id}-days`}
        type="number"
        min={1}
        max={3650}
        inputMode="numeric"
        value={days}
        onChange={(event) => setDays(event.target.value)}
      />
      <BusyButton type="submit" busy={create.isPending} disabled={environments.length === 0}>
        {t("tokens.create.submit")}
      </BusyButton>
      {create.isError && <ProblemMessage error={create.error} message="tokens.create.error" />}
    </form>
  );
}

/** The secret of a new token, shown once. It takes the focus, so that it is not missed. */
function CreatedSecret({ secret, onDismiss }: { secret: string; onDismiss: () => void }) {
  const { t } = useI18n();
  const id = useId();
  const heading = useFocusOnOpen<HTMLHeadingElement>();
  const [copy, setCopy] = useState<"tokens.created.copied" | "tokens.created.copyFailed">();

  const copyToClipboard = async () => {
    try {
      await navigator.clipboard.writeText(secret);
      setCopy("tokens.created.copied");
    } catch {
      setCopy("tokens.created.copyFailed");
    }
  };

  return (
    <section className="notice" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`} ref={heading} tabIndex={-1}>
        {t("tokens.created.title")}
      </h2>
      <p id={`${id}-warning`}>{t("tokens.created.warning")}</p>
      <input
        readOnly
        value={secret}
        aria-label={t("tokens.created.title")}
        aria-describedby={`${id}-warning`}
        onFocus={(event) => event.target.select()}
      />
      <button type="button" onClick={copyToClipboard}>
        {t("tokens.created.copy")}
      </button>{" "}
      <button type="button" onClick={onDismiss}>
        {t("tokens.created.dismiss")}
      </button>
      <p role="status">{copy === undefined ? "" : t(copy)}</p>
    </section>
  );
}
