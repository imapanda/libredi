import type { Components } from "@libredi/contracts/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import type { EnvironmentKey } from "../EnvironmentSelect.tsx";
import { useI18n } from "../i18n/i18n.tsx";
import { ProblemMessage } from "../ProblemMessage.tsx";
import { roleAllows, useMe, useSession } from "../session.tsx";

type Endpoint = Components["schemas"]["Endpoint"];

/** Whether settings name the stored secret `field` (`{"stored": "<field>"}`), at any depth. */
export function namesSecret(settings: unknown, field: string): boolean {
  if (Array.isArray(settings)) return settings.some((item) => namesSecret(item, field));
  if (typeof settings !== "object" || settings === null) return false;
  const value = settings as Record<string, unknown>;
  if (value["stored"] === field && Object.keys(value).length === 1) return true;
  return Object.values(value).some((item) => namesSecret(item, field));
}

/** Must match the api: a letter, then letters, digits and dashes, 32 characters at most. */
const FIELD_PATTERN = "[a-z][a-zA-Z0-9\\-]{0,31}";

/**
 * The sealed secrets of one endpoint. Everyone who sees the page reads the list (field, key
 * and date, never a value); administrators store and remove. The value lives in the input only:
 * it is cleared as soon as the request is sent, and never kept in state, a query key, a URL or
 * the mutation's variables (which React Query keeps after the request).
 */
export function EndpointSecrets({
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
  const admin = roleAllows(useMe().role, "admin");
  const queryClient = useQueryClient();
  const id = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const value = useRef<HTMLInputElement>(null);
  /** The value on its way to the api: taken by the request, then forgotten. */
  const sending = useRef<string | undefined>(undefined);
  const [field, setField] = useState("password");
  const [done, setDone] = useState<string | undefined>(undefined);
  const key = ["endpoint-secrets", environment, endpoint.id];
  const params = { environment, id: endpoint.id };
  const dates = new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "short" });

  const secrets = useQuery({
    queryKey: key,
    queryFn: () => api.listEndpointSecrets({ params }),
  });
  const save = useMutation({
    mutationFn: (name: string) => {
      const secret = sending.current ?? "";
      sending.current = undefined;
      return api.setEndpointSecret({
        params: { ...params, field: name },
        body: { value: secret },
      });
    },
    onSuccess: async (_stored, name) => {
      setDone(t("endpointSecrets.saved", { field: name }));
      await queryClient.invalidateQueries({ queryKey: key });
    },
  });
  const remove = useMutation({
    mutationFn: (name: string) => api.deleteEndpointSecret({ params: { ...params, field: name } }),
    onSuccess: async (_none, name) => {
      setDone(t("endpointSecrets.removed", { field: name }));
      await queryClient.invalidateQueries({ queryKey: key });
    },
  });

  // The panel opens on its heading, so that a keyboard or screen reader user lands in it.
  useEffect(() => {
    heading.current?.focus();
  }, []);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const input = value.current;
    if (input === null) return;
    sending.current = input.value;
    // Cleared at once, whatever the answer: the value is never kept after it is sent.
    input.value = "";
    setDone(undefined);
    remove.reset();
    save.mutate(field);
  };

  return (
    <section aria-labelledby={`${id}-title`} className="panel">
      <h2 id={`${id}-title`} ref={heading} tabIndex={-1}>
        {t("endpointSecrets.title", { name: endpoint.name })}
      </h2>
      <p className="hint">{t("endpointSecrets.hint")}</p>

      {secrets.isPending ? (
        <p role="status">{t("endpointSecrets.loading")}</p>
      ) : secrets.isError ? (
        <ProblemMessage error={secrets.error} message="endpointSecrets.error" />
      ) : secrets.data.items.length === 0 ? (
        <p>{t("endpointSecrets.empty")}</p>
      ) : (
        <table>
          <caption className="visually-hidden">{t("endpointSecrets.list")}</caption>
          <thead>
            <tr>
              <th scope="col">{t("endpointSecrets.field")}</th>
              <th scope="col">{t("endpointSecrets.keyId")}</th>
              <th scope="col">{t("endpointSecrets.updatedAt")}</th>
              {admin && (
                <th scope="col">
                  <span className="visually-hidden">{t("endpointSecrets.remove")}</span>
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {secrets.data.items.map((secret) => (
              <tr key={secret.field}>
                <th scope="row">
                  <code>{secret.field}</code>
                </th>
                <td>
                  <code>{secret.keyId}</code>
                </td>
                <td>{dates.format(new Date(secret.updatedAt))}</td>
                {admin && (
                  <td>
                    <button
                      type="button"
                      aria-label={t("endpointSecrets.removeLabel", { field: secret.field })}
                      disabled={remove.isPending}
                      onClick={() => {
                        // A sealed secret cannot be recovered (#584): say what, where, and what
                        // stops without it, and remove nothing unless the administrator agrees.
                        const question = t(
                          namesSecret(endpoint.settings, secret.field)
                            ? "endpointSecrets.removeConfirmNamed"
                            : "endpointSecrets.removeConfirm",
                          {
                            field: secret.field,
                            name: endpoint.name,
                            environment: t(`environment.${environment}`),
                          },
                        );
                        if (!globalThis.confirm(question)) return;
                        setDone(undefined);
                        save.reset();
                        remove.mutate(secret.field);
                      }}
                    >
                      {t("endpointSecrets.remove")}
                    </button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {admin && (
        <form onSubmit={submit}>
          <label htmlFor={`${id}-field`}>{t("endpointSecrets.fieldName")}</label>
          <input
            id={`${id}-field`}
            required
            pattern={FIELD_PATTERN}
            maxLength={32}
            autoComplete="off"
            spellCheck={false}
            value={field}
            onChange={(event) => setField(event.target.value)}
          />
          <label htmlFor={`${id}-value`}>{t("endpointSecrets.value")}</label>
          <input
            id={`${id}-value`}
            ref={value}
            type="password"
            required
            maxLength={16384}
            autoComplete="new-password"
            spellCheck={false}
          />
          <div className="row">
            <button type="submit" disabled={save.isPending}>
              {t(save.isPending ? "endpointSecrets.saving" : "endpointSecrets.save")}
            </button>
          </div>
        </form>
      )}

      <div aria-live="polite">
        {save.isError && <ProblemMessage error={save.error} message="endpointSecrets.saveError" />}
        {remove.isError && (
          <ProblemMessage error={remove.error} message="endpointSecrets.removeError" />
        )}
        {done !== undefined && <p role="status">{done}</p>}
      </div>
      <div className="row">
        <button type="button" onClick={onClose}>
          {t("endpointSecrets.close")}
        </button>
      </div>
    </section>
  );
}
