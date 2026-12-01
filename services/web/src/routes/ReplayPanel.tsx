import type { Components } from "@libredi/contracts/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useId, useState } from "react";
import { useI18n } from "../i18n/i18n.tsx";
import { ProblemMessage } from "../ProblemMessage.tsx";
import { roleAllows, useMe, useSession } from "../session.tsx";

type Message = Components["schemas"]["Message"];

/**
 * Replays a failed message as a new one, linked to it (#124), with the mapping version chosen.
 * In a test environment only, until replay in production is decided (#98); for operators. The
 * original stays as it is; the new message is linked once made.
 */
export function ReplayPanel({ message }: { message: Message }) {
  const { t } = useI18n();
  const { api } = useSession();
  const queryClient = useQueryClient();
  const id = useId();
  const operator = roleAllows(useMe().role, "operator");
  const mappings = useQuery({
    queryKey: ["mappings"],
    queryFn: () => api.listMappings(),
    enabled: operator && message.environment !== "production",
  });
  const [mappingId, setMappingId] = useState("");
  const [version, setVersion] = useState("");
  const [reason, setReason] = useState("");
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
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["messages"] }),
  });

  if (message.state !== "failed" || !operator) return null;
  if (message.environment === "production") {
    return (
      <section aria-labelledby={`${id}-title`}>
        <h2 id={`${id}-title`}>{t("replay.title")}</h2>
        <p className="hint">{t("replay.productionHint")}</p>
      </section>
    );
  }
  const chosen = mappings.data?.items.find((mapping) => mapping.id === mappingId);
  return (
    <section aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>{t("replay.title")}</h2>
      <p className="hint">{t("replay.intro")}</p>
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
          <button type="submit" disabled={replay.isPending || mappingId === "" || version === ""}>
            {t("replay.submit")}
          </button>
          {replay.isError && <ProblemMessage error={replay.error} message="replay.error" />}
        </form>
      )}
    </section>
  );
}
