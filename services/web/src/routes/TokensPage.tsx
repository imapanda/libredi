import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useId, useState } from "react";
import { useI18n } from "../i18n/i18n.tsx";
import { type ApiToken, type Role, roleAllows, useMe, useSession } from "../session.tsx";

const ROLES: readonly Role[] = ["viewer", "operator", "admin"];

function status(token: ApiToken, now: number): "active" | "revoked" | "expired" {
  if (token.revokedAt !== null) return "revoked";
  if (token.expiresAt !== null && Date.parse(token.expiresAt) <= now) return "expired";
  return "active";
}

export function TokensPage() {
  const { t } = useI18n();
  const me = useMe();
  if (!roleAllows(me.role, "admin")) {
    return (
      <section aria-labelledby="tokens-title">
        <h1 id="tokens-title">{t("tokens.title")}</h1>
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
  const tokens = useQuery({ queryKey: ["tokens"], queryFn: () => api.listTokens() });
  const [secret, setSecret] = useState<string | undefined>();
  const dates = new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "short" });
  const now = Date.now();

  const revoke = useMutation({
    mutationFn: (id: string) => api.revokeToken({ params: { id } }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["tokens"] }),
  });

  return (
    <section aria-labelledby="tokens-title">
      <h1 id="tokens-title">{t("tokens.title")}</h1>
      {secret !== undefined && (
        <CreatedSecret secret={secret} onDismiss={() => setSecret(undefined)} />
      )}
      <CreateTokenForm onCreated={setSecret} />
      {tokens.isPending ? (
        <p role="status">{t("tokens.loading")}</p>
      ) : tokens.isError ? (
        <p role="alert">{t("tokens.error")}</p>
      ) : tokens.data.items.length === 0 ? (
        <p>{t("tokens.empty")}</p>
      ) : (
        <table>
          <caption className="visually-hidden">{t("tokens.title")}</caption>
          <thead>
            <tr>
              <th scope="col">{t("tokens.column.name")}</th>
              <th scope="col">{t("tokens.column.role")}</th>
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
                  <th scope="row">{token.name}</th>
                  <td>{t(`role.${token.role}`)}</td>
                  <td>{dates.format(new Date(token.createdAt))}</td>
                  <td>
                    {token.expiresAt === null
                      ? t("tokens.never")
                      : dates.format(new Date(token.expiresAt))}
                  </td>
                  <td>{t(`tokens.status.${state}`)}</td>
                  <td>
                    {state === "active" && (
                      <button
                        type="button"
                        aria-label={t("tokens.revokeLabel", { name: token.name })}
                        disabled={revoke.isPending}
                        onClick={() => {
                          if (globalThis.confirm(t("tokens.revokeConfirm", { name: token.name }))) {
                            revoke.mutate(token.id);
                          }
                        }}
                      >
                        {t("tokens.revoke")}
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}

function CreateTokenForm({ onCreated }: { onCreated: (secret: string) => void }) {
  const { t } = useI18n();
  const { api } = useSession();
  const queryClient = useQueryClient();
  const id = useId();
  const [name, setName] = useState("");
  const [role, setRole] = useState<Role>("viewer");
  const [days, setDays] = useState("");

  const create = useMutation({
    mutationFn: () =>
      api.createToken({
        body: { name: name.trim(), role, ...(days === "" ? {} : { expiresInDays: Number(days) }) },
      }),
    onSuccess: (created) => {
      onCreated(created.secret);
      setName("");
      setDays("");
      return queryClient.invalidateQueries({ queryKey: ["tokens"] });
    },
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    create.mutate();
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
      <button type="submit" disabled={create.isPending}>
        {t("tokens.create.submit")}
      </button>
      {create.isError && <p role="alert">{t("tokens.create.error")}</p>}
    </form>
  );
}

function CreatedSecret({ secret, onDismiss }: { secret: string; onDismiss: () => void }) {
  const { t } = useI18n();
  const id = useId();
  return (
    <div role="alert" className="notice">
      <h2>{t("tokens.created.title")}</h2>
      <p id={`${id}-warning`}>{t("tokens.created.warning")}</p>
      <input
        readOnly
        value={secret}
        aria-label={t("tokens.created.title")}
        aria-describedby={`${id}-warning`}
        onFocus={(event) => event.target.select()}
      />
      <button type="button" onClick={onDismiss}>
        {t("tokens.created.dismiss")}
      </button>
    </div>
  );
}
