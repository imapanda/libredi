import type { Components } from "@libredi/contracts/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useId, useState } from "react";
import { useI18n } from "../i18n/i18n.tsx";
import { ProblemMessage } from "../ProblemMessage.tsx";
import { roleAllows, useMe, useSession } from "../session.tsx";

type Message = Components["schemas"]["Message"];

/** The states a message is replayed from (decided for #98 on 2026-12-04). */
export const REPLAYABLE: readonly Message["state"][] = ["failed", "delivered", "acknowledged"];

/** Whether a token replays in an environment: operators in test, admins of production there. */
export function mayReplay(me: ReturnType<typeof useMe>, environment: string): boolean {
  return environment === "production"
    ? roleAllows(me.role, "admin") && me.environments.includes("production")
    : roleAllows(me.role, "operator");
}

/**
 * Replays a message as a new one, linked to it (#124), with the mapping version chosen: a failed,
 * delivered or acknowledged message, by operators in test and by admins of production there, with
 * promoted versions only (the api checks it). Replaying a delivered message delivers its file
 * again: it is asked for in so many words. The original stays as it is; the new message is linked
 * once made.
 */
export function ReplayPanel({ message }: { message: Message }) {
  const { t } = useI18n();
  const { api } = useSession();
  const queryClient = useQueryClient();
  const id = useId();
  const me = useMe();
  const production = message.environment === "production";
  const allowed = mayReplay(me, message.environment);
  const offered = allowed && REPLAYABLE.includes(message.state);
  const redelivers = message.state !== "failed";
  const mappings = useQuery({
    queryKey: ["mappings"],
    queryFn: () => api.listMappings(),
    enabled: offered,
  });
  const [mappingId, setMappingId] = useState("");
  const [version, setVersion] = useState("");
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  // One key per replay asked: a second click returns the same replay instead of a second one.
  const [key] = useState(() => `replay-${crypto.randomUUID()}`);
  const replay = useMutation({
    mutationFn: () =>
      api.replayMessage({
        params: { environment: message.environment, id: message.id },
        headers: { "Idempotency-Key": key },
        body: {
          mappings: [{ mappingId, version: Number(version) }],
          ...(reason.trim() === "" ? {} : { reason: reason.trim() }),
        },
      }),
    // The list, and the history of this message, which names its replays.
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ["messages"] }),
        queryClient.invalidateQueries({ queryKey: ["message-history", message.id] }),
      ]),
  });

  if (!offered) return null;
  const chosen = mappings.data?.items.find((mapping) => mapping.id === mappingId);
  return (
    <section aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>{t("replay.title")}</h2>
      <p className="hint">{t("replay.intro")}</p>
      {production && <p className="hint">{t("replay.productionHint")}</p>}
      {replay.isSuccess ? (
        <p role="status">
          {t("replay.done")}{" "}
          <Link to="/messages/$id" params={{ id: replay.data.id }}>
            <code>{replay.data.id}</code>
          </Link>
        </p>
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            replay.mutate();
          }}
        >
          <p>
            <label htmlFor={`${id}-mapping`}>{t("replay.mapping")}</label>
            <select
              id={`${id}-mapping`}
              value={mappingId}
              required
              onChange={(event) => {
                setMappingId(event.target.value);
                const found = mappings.data?.items.find((m) => m.id === event.target.value);
                setVersion(found === undefined ? "" : String(found.latestVersion));
              }}
            >
              <option value="">{t("replay.chooseMapping")}</option>
              {mappings.data?.items.map((mapping) => (
                <option key={mapping.id} value={mapping.id}>
                  {mapping.name}
                </option>
              ))}
            </select>
          </p>
          <p>
            <label htmlFor={`${id}-version`}>{t("replay.version")}</label>
            <input
              id={`${id}-version`}
              type="number"
              min={1}
              max={chosen?.latestVersion ?? undefined}
              required
              value={version}
              onChange={(event) => setVersion(event.target.value)}
            />
          </p>
          <p>
            <label htmlFor={`${id}-reason`}>{t("replay.reason")}</label>
            <input
              id={`${id}-reason`}
              maxLength={500}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
            />
          </p>
          {redelivers && (
            <p>
              <input
                id={`${id}-redeliver`}
                type="checkbox"
                required
                checked={confirmed}
                onChange={(event) => setConfirmed(event.target.checked)}
              />{" "}
              <label htmlFor={`${id}-redeliver`}>{t("replay.redeliver")}</label>
            </p>
          )}
          <button
            type="submit"
            disabled={
              replay.isPending || mappingId === "" || version === "" || (redelivers && !confirmed)
            }
          >
            {t("replay.submit", { environment: message.environment })}
          </button>
          {replay.isError && <ProblemMessage error={replay.error} message="replay.error" />}
        </form>
      )}
    </section>
  );
}
