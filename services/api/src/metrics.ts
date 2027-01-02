import { countFromZero, defaultRegistry, type Registry } from "@libredi/service-kit";

/*
 * Gauges of the messages as the database holds them (#453), which the alerts
 * LibrediMessagesFailed, LibrediMessagesStuck and LibrediAcknowledgementsOverdue of
 * infra/observability read: the conditions of the in-app alerts of @libredi/alerts, told also to
 * Prometheus, which reaches the operator when the worker or the connectors are down. The api
 * owns the messages (ADR 12) and can read them; it counts them every minute while its metrics are
 * served (METRICS_PORT). Each replica of the api tells the same figures: the rules and dashboards
 * take their `max`, never their `sum`.
 */

/** How many messages of an environment are in a step of processing now, or failed. */
export interface StateCount {
  readonly environment: string;
  readonly state: string;
  readonly count: number;
}

/** The messages of an environment delivered to a partner who was asked for a CONTRL, and sent none. */
export interface AwaitedAcknowledgements {
  readonly environment: string;
  readonly awaited: number;
  /** How long the oldest of them has waited since it was delivered; 0 when none waits. */
  readonly oldestSeconds: number;
}

/** The messages of an environment in one step of processing (received, parsed, validated, mapped). */
export interface InProgress {
  readonly environment: string;
  readonly state: string;
  /** How long the oldest of them has been in that step; 0 when none is. */
  readonly oldestSeconds: number;
}

/**
 * The failed messages of an environment that wait for a person: received in the last days
 * (ALERT_WINDOW_DAYS, as the in-app alerts), not replayed, and whose alert nobody acknowledged.
 */
export interface FailedUnhandled {
  readonly environment: string;
  readonly count: number;
}

export interface MessageFigures {
  readonly states: readonly StateCount[];
  readonly failedUnhandled: readonly FailedUnhandled[];
  readonly inProgress: readonly InProgress[];
  readonly acknowledgements: readonly AwaitedAcknowledgements[];
  /** When the next API token expires, or expired in the last days; undefined when none does. */
  readonly nextTokenExpiry: Date | undefined;
}

/** Reads the figures from the database: PgMessageFigures of storage/postgres.ts. */
export interface MessageFiguresSource {
  read(): Promise<MessageFigures>;
}

export interface MessageMetricsOptions {
  readonly source: MessageFiguresSource;
  readonly registry?: Registry;
  /** How often to count. Default one minute. */
  readonly intervalMs?: number;
  /** Told when a count fails; the gauges then keep the figures of the last count that worked. */
  readonly onError: (error: unknown) => void;
}

export interface MessageMetrics {
  /** Counts now; resolves once the gauges are set, or the count has failed. */
  refresh(): Promise<void>;
  stop(): void;
}

const MINUTE = 60_000;

export function startMessageMetrics(options: MessageMetricsOptions): MessageMetrics {
  const registry = options.registry ?? defaultRegistry;
  // The files that the intake records, which the dashboards count (packages/contracts/src/dashboards.ts).
  for (const route of ["/messages", "/messages/archived"]) {
    countFromZero({ method: "POST", route, status: "201" }, registry);
  }
  const inState = registry.gauge(
    "libredi_messages_in_state",
    "Messages in each step of processing now, and those that failed, by environment and state.",
    ["environment", "state"],
  );
  const unhandled = registry.gauge(
    "libredi_messages_failed_unhandled",
    "Failed messages of the last 9 days that wait for a person, by environment: not those that were replayed, nor those whose alert was acknowledged.",
    ["environment"],
  );
  const inProgress = registry.gauge(
    "libredi_message_oldest_in_progress_seconds",
    "Seconds since the oldest message in a step of processing entered it, by environment and step (received, parsed, validated, mapped); 0 when none is.",
    ["environment", "state"],
  );
  const awaited = registry.gauge(
    "libredi_acknowledgements_awaited",
    "Messages delivered to a partner in the last 9 days that asked for an acknowledgement (CONTRL) and wait for it, by environment.",
    ["environment"],
  );
  const oldest = registry.gauge(
    "libredi_acknowledgement_oldest_wait_seconds",
    "Seconds since the oldest delivered outbound message still waiting for its acknowledgement was delivered, by environment; 0 when none waits.",
    ["environment"],
  );
  const expiry = registry.gauge(
    "libredi_api_token_next_expiry_timestamp_seconds",
    "When the next API token expires, or expired in the last 7 days, among those not revoked and made for more than 30 days; 0 when none does.",
  );
  const updated = registry.gauge(
    "libredi_message_figures_timestamp_seconds",
    "When the api last counted the messages of the database for its gauges; when it started, until its first count.",
  );
  // From the start, not from the first count that works: an api that never manages to count (the
  // database down at its start, a grant missing) makes LibrediMessageFiguresStale fire, rather
  // than leave every alert on the messages without a series, silent.
  updated.set(undefined, Math.floor(Date.now() / 1000));

  let running: Promise<void> | undefined;
  const refresh = (): Promise<void> => {
    // One count at a time: a slow database does not pile them up.
    running ??= options.source
      .read()
      .then((figures) => {
        // Every environment and step comes back, those at zero included: a step that empties
        // must say 0, not keep its last figure.
        for (const { environment, state, count } of figures.states) {
          inState.set({ environment, state }, count);
        }
        for (const figure of figures.failedUnhandled) {
          unhandled.set({ environment: figure.environment }, figure.count);
        }
        for (const figure of figures.inProgress) {
          const { environment, state } = figure;
          inProgress.set({ environment, state }, figure.oldestSeconds);
        }
        for (const figure of figures.acknowledgements) {
          awaited.set({ environment: figure.environment }, figure.awaited);
          oldest.set({ environment: figure.environment }, figure.oldestSeconds);
        }
        expiry.set(undefined, Math.floor((figures.nextTokenExpiry?.getTime() ?? 0) / 1000));
        updated.set(undefined, Math.floor(Date.now() / 1000));
      })
      .catch(options.onError)
      .finally(() => {
        running = undefined;
      });
    return running;
  };

  void refresh();
  const timer = setInterval(() => void refresh(), options.intervalMs ?? MINUTE);
  timer.unref();
  return { refresh, stop: () => clearInterval(timer) };
}
