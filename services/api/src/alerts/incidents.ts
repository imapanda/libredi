import {
  type Environment,
  findIncidents,
  type MessageIncidentKind,
  type MessageSnapshot,
  undeliveredAcknowledgements,
} from "@libredi/alerts";
import type { AlertSettingsService } from "./service.ts";

/** How far back the worker's sweeps look: a message received earlier is not alerted on. */
export const ALERT_WINDOW_DAYS = 9;
const DAY = 86_400_000;
const MINUTE = 60_000;

/** A message that may be an incident, with the name of its file. */
export interface AlertMessage {
  readonly snapshot: MessageSnapshot;
  readonly fileName: string | null;
}

/**
 * Which messages to read, as `api.alert_messages` takes them: received since
 * `receivedAfter`, and failed (when `failed`), in a step of processing since `stuckSince` or
 * earlier, or delivered since `unacknowledgedSince` or earlier (null: never).
 */
export interface AlertCandidates {
  readonly receivedAfter: Date;
  readonly failed: boolean;
  readonly stuckSince: Date | null;
  readonly unacknowledgedSince: Date | null;
}

/** Where the incidents' messages are read: the api's own tables. */
export interface AlertMessageSource {
  /** For each kind of alert, the oldest, and one more than {@link MAX_CANDIDATES} when there are. */
  candidates(environment: Environment, query: AlertCandidates): Promise<AlertMessage[]>;
  /**
   * The messages received whose acknowledgement did not reach the partner since `failedAfter`, as
   * `api.worker_undelivered_acknowledgements` gives them: `since` is when, and `error` why.
   */
  undelivered(environment: Environment, failedAfter: Date): Promise<AlertMessage[]>;
}

export class MemoryAlertMessageSource implements AlertMessageSource {
  readonly #messages: AlertMessage[] = [];
  add(message: AlertMessage): void {
    this.#messages.push(message);
  }
  async candidates(environment: Environment): Promise<AlertMessage[]> {
    return this.#messages.filter((message) => message.snapshot.environment === environment);
  }
  /** The messages whose acknowledgement did not reach the partner, as a test gives them. */
  readonly unanswered: AlertMessage[] = [];
  async undelivered(environment: Environment): Promise<AlertMessage[]> {
    return this.unanswered.filter((message) => message.snapshot.environment === environment);
  }
}

/** Someone's "I am on it" for an incident. */
export interface Acknowledgement {
  readonly at: Date;
  readonly tokenId: string;
  readonly note: string | null;
}

export interface AcknowledgementStore {
  /** The acknowledgements among `incidents`, by incident. */
  find(
    environment: Environment,
    incidents: readonly string[],
  ): Promise<Map<string, Acknowledgement>>;
  /** Records the acknowledgement once: when the incident has one, that one comes back (`created` false). */
  record(
    environment: Environment,
    incident: string,
    acknowledgement: Acknowledgement,
  ): Promise<{ acknowledgement: Acknowledgement; created: boolean }>;
}

export class MemoryAcknowledgementStore implements AcknowledgementStore {
  readonly #rows = new Map<string, Acknowledgement>();
  async find(environment: Environment, incidents: readonly string[]) {
    const found = new Map<string, Acknowledgement>();
    for (const incident of incidents) {
      const row = this.#rows.get(`${environment}/${incident}`);
      if (row !== undefined) found.set(incident, row);
    }
    return found;
  }
  async record(environment: Environment, incident: string, acknowledgement: Acknowledgement) {
    const key = `${environment}/${incident}`;
    const first = this.#rows.get(key);
    if (first !== undefined) return { acknowledgement: first, created: false };
    this.#rows.set(key, acknowledgement);
    return { acknowledgement, created: true };
  }
}

/** An incident of an environment now, as the console lists it. */
export interface AlertIncidentItem {
  readonly incident: string;
  readonly kind: MessageIncidentKind;
  readonly messageId: string;
  readonly fileName: string | null;
  readonly partner: string | null;
  readonly state: string;
  readonly since: Date;
  readonly error: { readonly code: string; readonly message: string } | null;
  readonly acknowledged: Acknowledgement | null;
}

/**
 * The most messages of each kind that one listing reads: far above what a person can act on. A source
 * gives one more when there are more, so that the list says it was cut.
 */
export const MAX_CANDIDATES = 5000;

/** What a message alerts for, by its state: each kind has its own share of a list (#698). */
function groupOf({ snapshot }: AlertMessage): "failed" | "unacknowledged" | "stuck" {
  if (snapshot.state === "failed") return "failed";
  return snapshot.state === "delivered" ? "unacknowledged" : "stuck";
}

/** The items by the group that `of` gives, in their order. */
function grouped<T>(items: readonly T[], of: (item: T) => string): T[][] {
  return [...Map.groupBy(items, of).values()];
}

/**
 * The first `limit` items of a list, shared among their kinds when they are more: a kind with few has
 * them all, and what it leaves goes to the others. Without it, hundreds of messages that wait for an
 * acknowledgement would hide the one that failed this morning.
 */
function shared(items: readonly AlertIncidentItem[], limit: number): AlertIncidentItem[] {
  if (items.length <= limit) return [...items];
  const kinds = grouped(items, (item) => item.kind).sort((a, b) => a.length - b.length);
  const kept = new Set<AlertIncidentItem>();
  kinds.forEach((kind, index) => {
    const share = Math.ceil((limit - kept.size) / (kinds.length - index));
    for (const item of kind.slice(0, share)) kept.add(item);
  });
  return items.filter((item) => kept.has(item));
}

/** The incidents of an environment now, found as the worker's sweeps find them. */
export class AlertIncidentService {
  readonly #settings: AlertSettingsService;
  readonly #source: AlertMessageSource;
  readonly #acknowledgements: AcknowledgementStore;
  readonly #now: () => Date;

  constructor(
    settings: AlertSettingsService,
    source: AlertMessageSource = new MemoryAlertMessageSource(),
    acknowledgements: AcknowledgementStore = new MemoryAcknowledgementStore(),
    now: () => Date = () => new Date(),
  ) {
    this.#settings = settings;
    this.#source = source;
    this.#acknowledgements = acknowledgements;
    this.#now = now;
  }

  /**
   * Oldest first, at most `limit`, each kind with its share; `truncated` when there were more, or when
   * the messages of a kind reached {@link MAX_CANDIDATES} (its newest are then not listed).
   */
  async list(
    environment: Environment,
    limit: number,
  ): Promise<{ items: AlertIncidentItem[]; truncated: boolean }> {
    const { items, capped } = await this.#read(environment);
    return { items: shared(items, limit), truncated: capped || items.length > limit };
  }

  async #all(environment: Environment): Promise<AlertIncidentItem[]> {
    return (await this.#read(environment)).items;
  }

  async #read(environment: Environment): Promise<{ items: AlertIncidentItem[]; capped: boolean }> {
    const settings = await this.#settings.get(environment);
    const now = this.#now();
    const ago = (minutes: number | null) =>
      minutes === null ? null : new Date(now.getTime() - minutes * MINUTE);
    const receivedAfter = new Date(now.getTime() - ALERT_WINDOW_DAYS * DAY);
    const [read, unanswered] = await Promise.all([
      this.#source.candidates(environment, {
        receivedAfter,
        failed: settings.failed,
        stuckSince: ago(settings.stuckAfterMinutes),
        unacknowledgedSince: ago(settings.acknowledgementWithinMinutes),
      }),
      this.#source.undelivered(environment, receivedAfter),
    ]);
    const kinds = grouped(read, groupOf);
    const capped = [...kinds, unanswered].some((kind) => kind.length > MAX_CANDIDATES);
    const messages = kinds.flatMap((kind) => kind.slice(0, MAX_CANDIDATES));
    const names = new Map(
      [...messages, ...unanswered].map((message) => [message.snapshot.id, message.fileName]),
    );
    const incidents = [
      ...findIncidents(
        messages.map((message) => message.snapshot),
        settings,
        now,
      ),
      ...undeliveredAcknowledgements(
        unanswered.slice(0, MAX_CANDIDATES).map((message) => message.snapshot),
        settings,
      ),
    ].sort(
      (a, b) =>
        a.message.since.getTime() - b.message.since.getTime() ||
        a.message.id.localeCompare(b.message.id),
    );
    const acknowledged = await this.#acknowledgements.find(
      environment,
      incidents.map((incident) => incident.id),
    );
    const items = incidents.map(({ id, kind, message }) => ({
      incident: id,
      kind,
      messageId: message.id,
      fileName: names.get(message.id) ?? null,
      partner: message.partner ?? null,
      state: message.state,
      since: message.since,
      error: message.error === undefined ? null : { ...message.error },
      acknowledged: acknowledged.get(id) ?? null,
    }));
    return { items, capped };
  }

  /**
   * Acknowledges an incident that is current in the environment: undefined when it is not. The
   * same incident acknowledged again gives back the first acknowledgement (`created` false).
   */
  async acknowledge(
    environment: Environment,
    incident: string,
    by: { readonly tokenId: string; readonly note: string | null },
  ): Promise<{ item: AlertIncidentItem; created: boolean } | undefined> {
    const item = (await this.#all(environment)).find((found) => found.incident === incident);
    if (item === undefined) return undefined;
    const { acknowledgement, created } = await this.#acknowledgements.record(
      environment,
      incident,
      { at: this.#now(), ...by },
    );
    return { item: { ...item, acknowledged: acknowledgement }, created };
  }
}
