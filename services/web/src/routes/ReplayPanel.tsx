import { ApiError } from "@libredi/api-client";
import type { Components } from "@libredi/contracts/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useId, useState } from "react";
import { useI18n } from "../i18n/i18n.tsx";
import { ProblemMessage } from "../ProblemMessage.tsx";
import { randomId } from "../random-id.ts";
import { roleAllows, useMe, useSession } from "../session.tsx";

type Message = Components["schemas"]["Message"];

/**
 * The states a message is replayed from, with others or by itself (decided for #98 on 2026-12-04).
 * A duplicate is replayed by itself only, by someone who looked at its orders (#680).
 */
export const REPLAYABLE: readonly Message["state"][] = ["failed", "delivered", "acknowledged"];

/** Whether a token replays in an environment: operators in test, admins of production there. */
export function mayReplay(me: ReturnType<typeof useMe>, environment: string): boolean {
  return environment === "production"
    ? roleAllows(me.role, "admin") && me.environments.includes("production")
    : roleAllows(me.role, "operator");
}

/** The code of a replay refused because it would deliver the file again. */
export const WOULD_DELIVER_AGAIN = "WOULD_DELIVER_AGAIN";
/** The code of a replay that several flows could run. */
const FLOW_AMBIGUOUS = "FLOW_AMBIGUOUS";
const refusedWith = (error: unknown, code: string): boolean =>
  error instanceof ApiError && error.problem?.code === code;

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
  const duplicate = message.state === "duplicate";
  const offered = allowed && (duplicate || REPLAYABLE.includes(message.state));
  // Delivered already, by this message or by the one that replayed it. The api knows more, such as
  // a replay made since: it refuses, and the question is then asked.
  const [refused, setRefused] = useState(false);
  const redelivers =
    refused ||
    (message.state !== "failed" && !duplicate) ||
    (message.replay != null && message.replay.state !== "failed");
  const [mode, setMode] = useState<VersionMode>("flow");
  const mappings = useQuery({
    queryKey: ["mappings"],
    queryFn: () => api.listMappings(),
    enabled: offered && mode === "chosen",
  });
  const [mappingId, setMappingId] = useState("");
  const [version, setVersion] = useState("");
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  // Somebody looked at the orders of a duplicate: they are new (#680).
  const [newOrders, setNewOrders] = useState(false);
  // The message had no flow, and several could handle it: the api asks which one.
  const [ambiguous, setAmbiguous] = useState(false);
  const [flowId, setFlowId] = useState("");
  const flows = useQuery({
    queryKey: ["flows", message.environment],
    queryFn: () => api.listFlows({ params: { environment: message.environment } }),
    enabled: ambiguous,
  });
  // As the api counts them: those of its endpoint, else those of its partner.
  const able = (flows.data?.items ?? []).filter(
    (flow) =>
      flow.enabled &&
      flow.direction === message.direction &&
      (message.partnerId === null || flow.partnerId === message.partnerId),
  );
  const ofEndpoint = able.filter(
    (flow) => message.endpointId !== null && flow.sourceEndpointId === message.endpointId,
  );
  const candidates = ofEndpoint.length > 0 || message.partnerId === null ? ofEndpoint : able;
  // One key per replay asked: a second click returns the same replay instead of a second one.
  const [key] = useState(() => `replay-${randomId()}`);
  const replay = useMutation({
    mutationFn: () =>
      api.replayMessage({
        params: { environment: message.environment, id: message.id },
        headers: { "Idempotency-Key": key },
        body: {
          // Without versions, the api runs those of the message's flow.
          ...(mode === "flow" ? {} : { mappings: [{ mappingId, version: Number(version) }] }),
          ...(reason.trim() === "" ? {} : { reason: reason.trim() }),
          ...(redelivers && confirmed ? { deliverAgain: true } : {}),
          ...(duplicate && newOrders ? { newOrders } : {}),
          ...(flowId === "" ? {} : { flowId }),
        },
      }),
    onError: (error) => {
      setRefused((before) => before || refusedWith(error, WOULD_DELIVER_AGAIN));
      setAmbiguous((before) => before || refusedWith(error, FLOW_AMBIGUOUS));
    },
    // The list, and the history of this message, which names its replays.
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ["messages"] }),
        queryClient.invalidateQueries({ queryKey: ["message-history", message.id] }),
      ]),
  });

  if (!offered) return null;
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
          <p>
            <label htmlFor={`${id}-reason`}>{t("replay.reason")}</label>
            <input
              id={`${id}-reason`}
              maxLength={500}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
            />
          </p>
          {ambiguous && (
            <p>
              <label htmlFor={`${id}-flow-of`}>{t("replay.flow")}</label>
              <select
                id={`${id}-flow-of`}
                required
                value={flowId}
                onChange={(event) => setFlowId(event.target.value)}
              >
                <option value="">{t("replay.chooseFlow")}</option>
                {candidates.map((flow) => (
                  <option key={flow.id} value={flow.id}>
                    {flow.name}
                  </option>
                ))}
              </select>
            </p>
          )}
          {duplicate && (
            <p>
              <input
                id={`${id}-new-orders`}
                type="checkbox"
                required
                checked={newOrders}
                onChange={(event) => setNewOrders(event.target.checked)}
              />{" "}
              <label htmlFor={`${id}-new-orders`}>{t("replay.newOrders")}</label>
            </p>
          )}
          {redelivers && (
            <p>
              <input
                id={`${id}-redeliver`}
                type="checkbox"
                required
                checked={confirmed}
                onChange={(event) => setConfirmed(event.target.checked)}
              />{" "}
              <label htmlFor={`${id}-redeliver`}>
                {t(
                  message.state === "failed" || duplicate
                    ? "replay.redeliverFile"
                    : "replay.redeliver",
                )}
              </label>
            </p>
          )}
          <button
            type="submit"
            disabled={
              replay.isPending ||
              (mode === "chosen" && (mappingId === "" || version === "")) ||
              (redelivers && !confirmed) ||
              (duplicate && !newOrders) ||
              (ambiguous && flowId === "")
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

type Mapping = Components["schemas"]["Mapping"];

/** Which mapping versions a replay runs: those of the message's flow, or one chosen (#439). */
export type VersionMode = "flow" | "chosen";

/**
 * The choice of the mapping versions of a replay. By default those the flow of each message runs
 * now: what sends back a message whose processing stopped, as it would have run. Or one mapping
 * version, chosen, to try a fix.
 */
export function VersionChoice({
  idPrefix,
  mode,
  onMode,
  mappings,
  mappingId,
  onMapping,
  version,
  onVersion,
}: {
  idPrefix: string;
  mode: VersionMode;
  onMode: (mode: VersionMode) => void;
  mappings: readonly Mapping[] | undefined;
  mappingId: string;
  onMapping: (mappingId: string, latestVersion: string) => void;
  version: string;
  onVersion: (version: string) => void;
}) {
  const { t } = useI18n();
  const chosen = mappings?.find((mapping) => mapping.id === mappingId);
  return (
    <>
      <fieldset>
        <legend>{t("replay.versions")}</legend>
        <p>
          <input
            id={`${idPrefix}-flow`}
            type="radio"
            name={`${idPrefix}-versions`}
            checked={mode === "flow"}
            onChange={() => onMode("flow")}
          />{" "}
          <label htmlFor={`${idPrefix}-flow`}>{t("replay.fromFlow")}</label>
        </p>
        <p>
          <input
            id={`${idPrefix}-chosen`}
            type="radio"
            name={`${idPrefix}-versions`}
            checked={mode === "chosen"}
            onChange={() => onMode("chosen")}
          />{" "}
          <label htmlFor={`${idPrefix}-chosen`}>{t("replay.choose")}</label>
        </p>
      </fieldset>
      {mode === "chosen" && (
        <>
          <p>
            <label htmlFor={`${idPrefix}-mapping`}>{t("replay.mapping")}</label>
            <select
              id={`${idPrefix}-mapping`}
              value={mappingId}
              required
              onChange={(event) => {
                const found = mappings?.find((m) => m.id === event.target.value);
                onMapping(
                  event.target.value,
                  found === undefined ? "" : String(found.latestVersion),
                );
              }}
            >
              <option value="">{t("replay.chooseMapping")}</option>
              {mappings?.map((mapping) => (
                <option key={mapping.id} value={mapping.id}>
                  {mapping.name}
                </option>
              ))}
            </select>
          </p>
          <p>
            <label htmlFor={`${idPrefix}-version`}>{t("replay.version")}</label>
            <input
              id={`${idPrefix}-version`}
              type="number"
              min={1}
              max={chosen?.latestVersion ?? undefined}
              required
              value={version}
              onChange={(event) => onVersion(event.target.value)}
            />
          </p>
        </>
      )}
    </>
  );
}
