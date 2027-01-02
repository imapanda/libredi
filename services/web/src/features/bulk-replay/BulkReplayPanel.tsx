import type { Components } from "@libredi/contracts/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useId, useRef, useState } from "react";
import { BusyButton } from "../../focus.tsx";
import { useI18n } from "../../i18n/i18n.tsx";
import { ProblemMessage } from "../../ProblemMessage.tsx";
import { keyOf, settled } from "../../replay-keys.ts";
import { isUnknownOutcome } from "../../retry.ts";
import { VersionChoice, type VersionMode, WOULD_DELIVER_AGAIN } from "../../routes/ReplayPanel.tsx";
import { useSession } from "../../session.tsx";
import { SLOW_CALL } from "../../slow-calls.ts";
import { FileProblem } from "../message-detail/FileProblem.tsx";
import { useBulkText } from "./messages.ts";

type Message = Components["schemas"]["Message"];

/** Messages one replay takes at most, as the api has it (BULK_REPLAY_LIMIT). */
export const BULK_LIMIT = 100;

/** The names of the files to confirm are folded beyond this many. */
const NAMES_SHOWN = 10;

/**
 * A replay being confirmed, frozen when it was reviewed: what the confirmation shows is what is
 * sent, whatever changes on the page meanwhile.
 */
interface Review {
  /** What is asked, whose key stays while its outcome is not known. */
  readonly order: string;
  readonly environment: string;
  /** Undefined: each message runs the versions its flow runs now (#439). */
  readonly mapping:
    | { readonly id: string; readonly name: string; readonly version: number }
    | undefined;
  readonly reason: string;
  /**
   * Those to deliver again, asked for in so many words: the ones shown as delivered when the box was
   * ticked. The api refuses any other, one by one, such as one replayed since.
   */
  readonly deliverAgain: readonly string[];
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
  capped,
  onClear,
  onReplayed,
}: {
  environment: string;
  selected: readonly Message[];
  /** Selecting all stopped at the limit. */
  capped: boolean;
  onClear: () => void;
  /** The messages an action sent, to take out of the selection. */
  onReplayed: (ids: readonly string[]) => void;
}) {
  const { t } = useI18n();
  const bt = useBulkText();
  const { api } = useSession();
  const queryClient = useQueryClient();
  const id = useId();
  const confirmTitle = useRef<HTMLHeadingElement>(null);
  const reviewButton = useRef<HTMLButtonElement>(null);
  const outcome = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<VersionMode>("flow");
  const mappings = useQuery({
    queryKey: ["mappings"],
    queryFn: () => api.listMappings(),
    enabled: mode === "chosen",
  });
  const [mappingId, setMappingId] = useState("");
  const [version, setVersion] = useState("");
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [review, setReview] = useState<Review | undefined>();
  // Delivered already, by the message or by the one that replayed it. The api knows more, such as a
  // replay made since: the messages it refused for that are asked about when selected again.
  const [refused, setRefused] = useState<ReadonlySet<string>>(new Set());
  const delivered = selected
    .filter(
      (message) =>
        refused.has(message.id) ||
        message.state !== "failed" ||
        (message.replay != null && message.replay.state !== "failed"),
    )
    .map((message) => message.id);
  const redelivers = delivered.length > 0;
  const chosen = mappings.data?.items.find((mapping) => mapping.id === mappingId);
  const nameOfEnvironment = (key: string) =>
    key === "test" || key === "production" ? t(`environment.${key}`) : key;

  const replay = useMutation({
    mutationFn: (order: Review) =>
      api.replayMessages(
        {
          params: { environment: order.environment },
          headers: { "Idempotency-Key": keyOf(order.order) },
          body: {
            // Never empty: a review needs a selection.
            messageIds: order.messages.map((message) => message.id) as [string, ...string[]],
            ...(order.mapping === undefined
              ? {}
              : { mappings: [{ mappingId: order.mapping.id, version: order.mapping.version }] }),
            ...(order.reason === "" ? {} : { reason: order.reason }),
            ...(order.deliverAgain.length === 0 ? {} : { deliverAgain: [...order.deliverAgain] }),
          },
        },
        SLOW_CALL,
      ),
    onSuccess: (result, order) => {
      // Here and not in the call below, which a panel that is gone no longer hears.
      settled(order.order);
      const again = result.items.filter((item) => item.code === WOULD_DELIVER_AGAIN);
      setRefused((before) => new Set([...before, ...again.map((item) => item.messageId)]));
      // Not waited for: the outcome is known, and is shown before a slow list is read again.
      void queryClient.invalidateQueries({ queryKey: ["messages"] });
    },
  });

  // Given to the call, which comes after the outcome is on the page, for the focus to go to it.
  const done = (_result: unknown, order: Review) => {
    setReview(undefined);
    setConfirmed(false);
    setFocus("outcome");
    onReplayed(order.messages.map((message) => message.id));
  };

  // Where the focus goes once rendered: the confirmation when it opens, the outcome when the
  // action is done, and the review button again when the confirmation is cancelled.
  const [focus, setFocus] = useState<"confirmation" | "outcome" | "review" | undefined>();
  useEffect(() => {
    if (focus === undefined) return;
    const target = { confirmation: confirmTitle, outcome, review: reviewButton }[focus];
    target.current?.focus();
    setFocus(undefined);
  }, [focus]);

  const names = new Map(
    (review ?? replay.variables)?.messages.map((message) => [message.id, message.name]) ?? [],
  );
  const nameOf = (messageId: string) => names.get(messageId) ?? messageId;

  return (
    <section aria-labelledby={`${id}-title`} className="bulk-replay">
      <h2 id={`${id}-title`}>{bt("bulk.title")}</h2>
      <p className="hint">{bt("bulk.intro")}</p>
      <p role="status">
        {bt("bulk.selected", { count: selected.length, limit: BULK_LIMIT })}
        {capped && ` ${bt("bulk.limit", { limit: BULK_LIMIT })}`}
      </p>
      {review === undefined ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            replay.reset();
            // The key of the action stays while its outcome is not known and the order is the same:
            // the messages it replayed already are then not replayed a second time (#686).
            const order = JSON.stringify([
              environment,
              mode === "flow" ? null : [mappingId, Number(version)],
              selected.map((message) => message.id).sort(),
            ]);
            setReview({
              order,
              environment,
              mapping:
                mode === "flow"
                  ? undefined
                  : { id: mappingId, name: chosen?.name ?? mappingId, version: Number(version) },
              reason: reason.trim(),
              deliverAgain: confirmed ? delivered : [],
              messages: selected.map((message) => ({
                id: message.id,
                name: message.fileName ?? message.id,
              })),
            });
            setFocus("confirmation");
          }}
        >
          <VersionChoice
            idPrefix={id}
            mode={mode}
            onMode={setMode}
            mappings={mappings.data?.items}
            mappingId={mappingId}
            onMapping={(chosenId, latest) => {
              setMappingId(chosenId);
              setVersion(latest);
            }}
            version={version}
            onVersion={setVersion}
          />
          {mappings.isError && (
            <ProblemMessage error={mappings.error} message="replay.mappingsError" />
          )}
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
                checked={confirmed}
                onChange={(event) => setConfirmed(event.target.checked)}
              />{" "}
              <label htmlFor={`${id}-redeliver`}>{bt("bulk.redeliver")}</label>
            </p>
          )}
          <p className="actions">
            <button
              ref={reviewButton}
              type="submit"
              disabled={
                selected.length === 0 || (mode === "chosen" && (mappingId === "" || version === ""))
              }
            >
              {bt("bulk.review", { count: selected.length })}
            </button>{" "}
            <BusyButton className="secondary" busy={selected.length === 0} onClick={onClear}>
              {bt("bulk.clear")}
            </BusyButton>
          </p>
        </form>
      ) : (
        <div className="confirmation">
          <h3 ref={confirmTitle} tabIndex={-1}>
            {bt("bulk.confirmTitle", { environment: nameOfEnvironment(review.environment) })}
          </h3>
          <p>{bt("bulk.confirmCount", { count: review.messages.length })}</p>
          <details open={review.messages.length <= NAMES_SHOWN}>
            <summary>{bt("bulk.confirmNames")}</summary>
            <ul className="plain">
              {review.messages.map(({ id: of, name }) => (
                <li key={of}>{name}</li>
              ))}
            </ul>
          </details>
          <p>{bt(review.deliverAgain.length > 0 ? "bulk.confirmAgain" : "bulk.confirmOnce")}</p>
          <p>
            {review.mapping === undefined
              ? bt("bulk.confirmFlow")
              : bt("bulk.confirmText", {
                  version: String(review.mapping.version),
                  mapping: review.mapping.name,
                })}
          </p>
          <p className="actions">
            <BusyButton
              busy={replay.isPending}
              onClick={() => replay.mutate(review, { onSuccess: done })}
            >
              {bt("bulk.confirm", { count: review.messages.length })}
            </BusyButton>{" "}
            <button
              type="button"
              disabled={replay.isPending}
              onClick={() => {
                setReview(undefined);
                setFocus("review");
              }}
            >
              {bt("bulk.cancel")}
            </button>
          </p>
        </div>
      )}
      {replay.isError && (
        <FileProblem
          error={replay.error}
          text={bt(isUnknownOutcome(replay.error) ? "bulk.unknown" : "bulk.error")}
        />
      )}
      {replay.isSuccess && (
        <div className="bulk-result" ref={outcome} tabIndex={-1}>
          <p>
            {bt("bulk.result", {
              replayed: replay.data.replayed,
              already: replay.data.alreadyReplayed,
              refused: replay.data.refused,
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
