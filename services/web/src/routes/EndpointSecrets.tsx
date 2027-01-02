import type { Components } from "@libredi/contracts/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useId, useRef, useState } from "react";
import type { EnvironmentKey } from "../EnvironmentSelect.tsx";
import { useEndpointsText } from "../features/endpoints/messages.ts";
import { SECRET_FIELD, storedSecrets } from "../features/endpoints/settings.ts";
import { BusyButton, useFocusNext, useFocusOnOpen } from "../focus.tsx";
import { useI18n } from "../i18n/i18n.tsx";
import { ProblemMessage, StaleNotice } from "../ProblemMessage.tsx";
import { roleAllows, useMe, useSession } from "../session.tsx";

type Endpoint = Components["schemas"]["Endpoint"];

/** Whether settings name the stored secret `field` (`{"stored": "<field>"}`), at any depth. */
export const namesSecret = (settings: unknown, field: string): boolean =>
  storedSecrets(settings).includes(field);

/**
 * The sealed secrets of one endpoint. Everyone who sees the page reads the list (field, key
 * and date, never a value); administrators store and remove. The value lives in the input only:
 * it is cleared as soon as the request is sent, and never kept in state, a query key, a URL or
 * the mutation's variables (which React Query keeps after the request).
 */
export function EndpointSecrets({
  environment,
  endpoint,
  firstField = "password",
  onClose,
}: {
  environment: EnvironmentKey;
  endpoint: Endpoint;
  /** The field the form starts on: one the settings name and that is not stored yet. */
  firstField?: string | undefined;
  onClose: () => void;
}) {
  const { t, language } = useI18n();
  const et = useEndpointsText();
  const { api } = useSession();
  const admin = roleAllows(useMe().role, "admin");
  const queryClient = useQueryClient();
  const id = useId();
  const focusNext = useFocusNext();
  // The panel opens on its heading, so that a keyboard or screen reader user lands in it.
  const heading = useFocusOnOpen<HTMLHeadingElement>();
  const value = useRef<HTMLInputElement>(null);
  /** The value on its way to the api: taken by the request, then forgotten. */
  const sending = useRef<string | undefined>(undefined);
  const [field, setField] = useState(firstField);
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
      // The row goes with its button.
      focusNext(`${id}-done`);
      await queryClient.invalidateQueries({ queryKey: key });
    },
  });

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

      <StaleNotice query={secrets} />
      {secrets.isPending ? (
        <p role="status">{t("endpointSecrets.loading")}</p>
      ) : secrets.data === undefined ? (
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
                    <BusyButton
                      aria-label={t("endpointSecrets.removeLabel", { field: secret.field })}
                      busy={remove.isPending}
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
                    </BusyButton>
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
            pattern={SECRET_FIELD}
            title={et("endpointForm.secret.format.stored")}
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
            <BusyButton type="submit" busy={save.isPending}>
              {t(save.isPending ? "endpointSecrets.saving" : "endpointSecrets.save")}
            </BusyButton>
          </div>
        </form>
      )}

      <div aria-live="polite">
        {save.isError && <ProblemMessage error={save.error} message="endpointSecrets.saveError" />}
        {remove.isError && (
          <ProblemMessage error={remove.error} message="endpointSecrets.removeError" />
        )}
        {done !== undefined && (
          <p role="status" id={`${id}-done`} tabIndex={-1}>
            {done}
          </p>
        )}
      </div>
      <div className="row">
        <button type="button" onClick={onClose}>
          {t("endpointSecrets.close")}
        </button>
      </div>
    </section>
  );
}
