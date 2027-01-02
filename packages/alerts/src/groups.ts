import { createHash } from "node:crypto";
import type { MessageIncident, MessageIncidentKind } from "./incidents.ts";

/**
 * How many incidents of one kind a sweep tells one by one. Beyond, they are told together (#834):
 * the worker back after a night has thousands of messages that wait, and a partner that sends a
 * broken file seldom sends one. A hundred emails a minute hide the one that matters.
 */
export const TOLD_ONE_BY_ONE = 10;

const HOUR = 3_600_000;

/** One incident for many of a kind: about the oldest, with how many there are and whose. */
function together(
  kind: MessageIncidentKind,
  incidents: readonly MessageIncident[],
  partner: string | undefined,
  now: Date,
): MessageIncident {
  const oldest = incidents.reduce((a, b) => (b.message.since < a.message.since ? b : a));
  const { message } = oldest;
  return {
    // The same for an hour, whoever is the oldest by then: one alert an hour while it lasts.
    id: createHash("sha256")
      .update(
        `together\n${kind}\n${message.environment}\n${partner === undefined ? "" : `partner ${partner}`}\n${Math.floor(now.getTime() / HOUR)}`,
      )
      .digest("hex"),
    kind,
    message,
    group: { messages: incidents.length, ...(partner === undefined ? {} : { partner }) },
  };
}

export interface Told {
  /** What to tell: incidents, and one in place of many. */
  readonly incidents: readonly MessageIncident[];
  /** The incidents each group tells of, by its id. */
  readonly groups: ReadonlyMap<string, readonly MessageIncident[]>;
}

/**
 * The alerts for these incidents of one environment: each its own while a kind has
 * {@link TOLD_ONE_BY_ONE} at most; beyond, one for each partner that has more than that, so that a
 * partner with a thousand does not hide the failure of another, and one for the others together
 * when they are still too many, or when too many partners have them.
 */
export function tellTogether(incidents: readonly MessageIncident[], now: Date): Told {
  const told: MessageIncident[] = [];
  const groups = new Map<string, readonly MessageIncident[]>();
  const group = (of: readonly MessageIncident[], partner?: string) => {
    const incident = together((of[0] as MessageIncident).kind, of, partner, now);
    groups.set(incident.id, of);
    told.push(incident);
  };
  const tell = (of: readonly MessageIncident[]) => {
    if (of.length > TOLD_ONE_BY_ONE) group(of);
    else told.push(...of);
  };
  for (const ofKind of Map.groupBy(incidents, (incident) => incident.kind).values()) {
    const partners = Map.groupBy(ofKind, (incident) => incident.message.partner);
    const busy = [...partners].filter(
      ([partner, of]) => partner !== undefined && of.length > TOLD_ONE_BY_ONE,
    );
    if (busy.length > TOLD_ONE_BY_ONE) {
      group(ofKind);
      continue;
    }
    for (const [partner, of] of busy) group(of, partner);
    const named = new Set(busy.map(([partner]) => partner));
    tell(ofKind.filter((incident) => !named.has(incident.message.partner)));
  }
  return { incidents: told, groups };
}
