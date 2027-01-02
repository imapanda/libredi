import {
  type Environment,
  findIncidents,
  type MessageIncident,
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
  /** The oldest of the failed, of the stuck and of the delivered: {@link MAX_CANDIDATES} + 1 of each. */
  candidates(environment: Environment, query: AlertCandidates): Promise<AlertMessage[]>;
  /**
   * The messages received whose acknowledgement did not reach the partner since `failedAfter`, as
   * `api.worker_undelivered_acknowledgements` gives them: `since` is when, and `error` why.
   */
  undelivered(environment: Environment, failedAfter: Date): Promise<AlertMessage[]>;
}

export class MemoryAlertMessageSource implements AlertMessageSource {
  readonly #messages: AlertMessage[] = [];
  /** The messages whose acknowledgement did not reach the partner, as a test gives them. */
  readonly unanswered: AlertMessage[] = [];
  add(message: AlertMessage): void {
    this.#messages.push(message);
  }
  async candidates(environment: Environment): Promise<AlertMessage[]> {
    return oldestFirst(this.#messages, environment);
  }
  async undelivered(environment: Environment): Promise<AlertMessage[]> {
    return oldestFirst(this.unanswered, environment);
  }
}

const oldestFirst = (messages: readonly AlertMessage[], environment: Environment) =>
  messages
    .filter((message) => message.snapshot.environment === environment)
    .sort((a, b) => a.snapshot.since.getTime() - b.snapshot.since.getTime());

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

/** Every kind of incident, those that need someone first before the others. */
const KINDS = Object.keys({
  failed: true,
  "acknowledgement-not-delivered": true,
  stuck: true,
  "missing-acknowledgement": true,
} satisfies Record<MessageIncidentKind, true>) as MessageIncidentKind[];

/** What a message given by {@link AlertMessageSource.candidates} may alert for, by its state. */
function kindOf({ snapshot }: AlertMessage): MessageIncidentKind {
  if (snapshot.state === "failed") return "failed";
  return snapshot.state === "delivered" ? "missing-acknowledgement" : "stuck";
}

/**
 * At most `limit` incidents, in their order. When there are more, each kind gives its first ones in
 * turn: a kind with few has them all, and the places it leaves go to the others. Otherwise, thousands
 * of messages that wait for an acknowledgement would hide the one that failed this morning (#698).
 */
function shared(incidents: readonly MessageIncident[], limit: number): MessageIncident[] {
  if (incidents.length <= limit) return [...incidents];
  const byKind = Map.groupBy(incidents, (incident) => incident.kind);
  const kept = new Set<MessageIncident>();
  for (let place = 0; kept.size < limit; place += 1) {
    for (const kind of KINDS) {
      const incident = byKind.get(kind)?.[place];
      if (incident !== undefined && kept.size < limit) kept.add(incident);
    }
  }
  return incidents.filter((incident) => kept.has(incident));
}

function itemOf(
  { id, kind, message }: MessageIncident,
  names: ReadonlyMap<string, string | null>,
  acknowledged: Acknowledgement | undefined,
): AlertIncidentItem {
  return {
    incident: id,
    kind,
    messageId: message.id,
    fileName: names.get(message.id) ?? null,
    partner: message.partner ?? null,
    state: message.state,
    since: message.since,
    error: message.error === undefined ? null : { ...message.error },
    acknowledged: acknowledged ?? null,
  };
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
    const { incidents, names, capped } = await this.#read(environment);
    const listed = shared(incidents, limit);
    const acknowledged = await this.#acknowledgements.find(
      environment,
      listed.map((incident) => incident.id),
    );
    return {
      items: listed.map((incident) => itemOf(incident, names, acknowledged.get(incident.id))),
      truncated: capped || incidents.length > limit,
    };
  }

  /** The incidents, oldest first, with the names of their files. */
  async #read(environment: Environment): Promise<{
    incidents: MessageIncident[];
    names: ReadonlyMap<string, string | null>;
    capped: boolean;
  }> {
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
    const kinds = [...Map.groupBy(read, kindOf).values()];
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
    return { incidents, names, capped };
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
    const { incidents, names } = await this.#read(environment);
    const found = incidents.find(({ id }) => id === incident);
    if (found === undefined) return undefined;
    const { acknowledgement, created } = await this.#acknowledgements.record(
      environment,
      incident,
      { at: this.#now(), ...by },
    );
    return { item: itemOf(found, names, acknowledgement), created };
  }
}
