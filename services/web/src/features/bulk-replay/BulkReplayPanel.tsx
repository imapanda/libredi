import type { Components } from "@libredi/contracts/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useId, useRef, useState } from "react";
import { useI18n } from "../../i18n/i18n.tsx";
import { useSession } from "../../session.tsx";
import { FileProblem } from "../message-detail/FileProblem.tsx";
import { useBulkText } from "./messages.ts";

type Message = Components["schemas"]["Message"];

/** Messages one replay takes at most, as the api has it (BULK_REPLAY_LIMIT). */
export const BULK_LIMIT = 100;

/** A replay being confirmed: its messages, frozen when it was reviewed, and its key. */
interface Review {
  readonly key: string;
  readonly messages: readonly { readonly id: string; readonly name: string }[];
}

/**
 * Replays the messages selected in the list (#124), each as a new message linked to it, with one
 * mapping version for all. Two steps: the form, then a confirmation that says how many messages,
 * where and with what, before anything is sent. The key of the action is made at the review, so
 * that sending it again (a second click, a retry) gives back the replays already made. The api
 * reports each message: replayed, already replayed by this action, or refused and why.
 */
export function BulkReplayPanel({
  environment,
  selected,
  onClear,
}: {
  environment: string;
  selected: readonly Message[];
  onClear: () => void;
}) {
  const { t } = useI18n();
  const bt = useBulkText();
  const { api } = useSession();
  const queryClient = useQueryClient();
  const id = useId();
  const confirmTitle = useRef<HTMLHeadingElement>(null);
  const mappings = useQuery({ queryKey: ["mappings"], queryFn: () => api.listMappings() });
  const [mappingId, setMappingId] = useState("");
  const [version, setVersion] = useState("");
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [review, setReview] = useState<Review | undefined>();
  const redelivers = selected.some((message) => message.state !== "failed");
  const chosen = mappings.data?.items.find((mapping) => mapping.id === mappingId);
  const environmentName =
    environment === "test" || environment === "production"
      ? t(`environment.${environment}`)
      : environment;

  const replay = useMutation({
    mutationFn: (order: Review) =>
      api.replayMessages({
        params: { environment },
        headers: { "Idempotency-Key": order.key },
        body: {
          // Never empty: a review needs a selection.
          messageIds: order.messages.map((message) => message.id) as [string, ...string[]],
          mappings: [{ mappingId, version: Number(version) }],
          ...(reason.trim() === "" ? {} : { reason: reason.trim() }),
        },
      }),
    onSuccess: async () => {
      setReview(undefined);
      setConfirmed(false);
      onClear();
      await queryClient.invalidateQueries({ queryKey: ["messages"] });
    },
  });

  // The confirmation takes the focus, so that the keyboard and screen readers land on it.
  useEffect(() => {
    if (review !== undefined) confirmTitle.current?.focus();
  }, [review]);

  const names = new Map(
    (review ?? replay.variables)?.messages.map((message) => [message.id, message.name]) ?? [],
  );
  const nameOf = (messageId: string) => names.get(messageId) ?? messageId;

  return (
    <section aria-labelledby={`${id}-title`} className="bulk-replay">
      <h2 id={`${id}-title`}>{bt("bulk.title")}</h2>
      <p className="hint">{bt("bulk.intro")}</p>
      <p role="status">
        {bt("bulk.selected", { count: String(selected.length), limit: String(BULK_LIMIT) })}
      </p>
      {review === undefined ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            replay.reset();
            setReview({
              key: `bulk-${crypto.randomUUID()}`,
              messages: selected.map((message) => ({
                id: message.id,
                name: message.fileName ?? message.id,
              })),
            });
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
              <label htmlFor={`${id}-redeliver`}>{bt("bulk.redeliver")}</label>
            </p>
          )}
          <p className="actions">
            <button
              type="submit"
              disabled={
                selected.length === 0 ||
                mappingId === "" ||
                version === "" ||
                (redelivers && !confirmed)
              }
            >
              {bt("bulk.review", { count: String(selected.length) })}
            </button>{" "}
            <button type="button" disabled={selected.length === 0} onClick={onClear}>
              {bt("bulk.clear")}
            </button>
          </p>
        </form>
      ) : (
        <div className="confirmation">
          <h3 ref={confirmTitle} tabIndex={-1}>
            {bt("bulk.confirmTitle", { environment: environmentName })}
          </h3>
          <p>{bt("bulk.confirmCount", { count: String(review.messages.length) })}</p>
          <p>{bt("bulk.confirmText", { version, mapping: chosen?.name ?? mappingId })}</p>
          <p className="actions">
            <button type="button" disabled={replay.isPending} onClick={() => replay.mutate(review)}>
              {bt("bulk.confirm", { count: String(review.messages.length) })}
            </button>{" "}
            <button type="button" disabled={replay.isPending} onClick={() => setReview(undefined)}>
              {bt("bulk.cancel")}
            </button>
          </p>
        </div>
      )}
      {replay.isError && <FileProblem error={replay.error} text={bt("bulk.error")} />}
      {replay.isSuccess && (
        <div className="bulk-result">
          <p role="status">
            {bt("bulk.result", {
              replayed: String(replay.data.replayed),
              already: String(replay.data.alreadyReplayed),
              refused: String(replay.data.refused),
            })}
          </p>
          <ul>
            {replay.data.items.map((item) => (
              <li key={item.messageId}>
                {item.replayId === null ? (
                  <>
                    {bt("bulk.refusedBecause", { message: nameOf(item.messageId) })}{" "}
                    <span lang="en">{item.detail}</span>
                  </>
                ) : (
                  <>
                    {bt("bulk.replayedAs", { message: nameOf(item.messageId) })}{" "}
                    <Link to="/messages/$id" params={{ id: item.replayId }}>
                      <code>{item.replayId}</code>
                    </Link>
                  </>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
