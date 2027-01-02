import type { Server } from "node:http";
import { limitRequests, type PlaceLimits, readWholeNumber } from "@libredi/service-kit";
import { type ApiLimits, DEFAULT_DATABASE_CONNECTIONS, SLOW_ROUTE_TIMEOUT_MS } from "./limits.ts";
import { CONCURRENT_DOWNLOADS } from "./messages/routes.ts";

/**
 * What the api does past its capacity (docs/operations.md#when-more-comes-than-a-replica-can-do).
 * Three classes of requests, each with places of its own, so that none takes what the others need:
 *
 * - `intake`: the files that come in, once received. Partners decide how many, and each takes a
 *   connection to the database, for as long as it waits for the other files of its partner. Together
 *   they have part of the pool, never all of it: the console still answers while partners flood.
 * - `files`: the files that go out, up to 50 MiB each, read from the archive as their clients take
 *   them: each holds a place until it is read, and a few parts of 1 MiB in memory.
 * - `console`: everything else, what an operator, an ERP or an assistant reads and changes.
 */
export type RequestClass = "intake" | "files" | "console";

const FILE = /^\/messages\/[^/]*\/(?:content|files\/[^/]*)$/;

export function classOf(method: string, path: string): RequestClass {
  if (method === "POST" && (path === "/messages" || path === "/messages/archived")) return "intake";
  if (method === "GET" && FILE.test(path)) return "files";
  return "console";
}

/** Requests worked on at once by a replica, per class. */
export interface ApiPlaces {
  readonly intake: number;
  readonly files: number;
  readonly console: number;
  /** Longest wait for a place, in milliseconds. */
  readonly maxWaitMs: number;
}

/** The part of the pool of PostgreSQL connections that the files that come in may take. */
const INTAKE_SHARE = 0.6;

/** The places of the intake with a pool of `connections`: one at least, and never the last one. */
export const intakePlaces = (connections: number): number =>
  Math.max(1, Math.floor(connections * INTAKE_SHARE));

export const DEFAULT_PLACES: ApiPlaces = {
  intake: intakePlaces(DEFAULT_DATABASE_CONNECTIONS),
  files: CONCURRENT_DOWNLOADS,
  console: 32,
  maxWaitMs: 2_000,
};

/** Waiting for a place, for each place of the class: what it does in well under `maxWaitMs`. */
const WAITING_PER_PLACE = 4;

/** The variables of the environment that set the places, and the figure each one sets. */
export const PLACE_VARIABLES = {
  LIBREDI_API_INTAKE_AT_ONCE: "intake",
  LIBREDI_API_FILES_AT_ONCE: "files",
  LIBREDI_API_REQUESTS_AT_ONCE: "console",
  LIBREDI_API_MAX_WAIT_MS: "maxWaitMs",
} as const satisfies Record<string, keyof ApiPlaces>;

/** The most of each: places past it would not be a limit, and a client gives up before the wait. */
const MOST: ApiPlaces = { intake: 1_000, files: 1_000, console: 1_000, maxWaitMs: 10_000 };

/**
 * The places, with the defaults replaced by the variables that are set; empty keeps the default.
 * Anything but a whole number in its range stops the api at start-up, and so does an intake that may
 * take every connection to the database: the console would stop with the first flood.
 */
export function placesFromEnv(env: NodeJS.ProcessEnv, databaseConnections: number): ApiPlaces {
  const places: Record<keyof ApiPlaces, number> = {
    ...DEFAULT_PLACES,
    intake: intakePlaces(databaseConnections),
  };
  for (const [name, field] of Object.entries(PLACE_VARIABLES)) {
    places[field] = readWholeNumber(env, name, places[field], { most: MOST[field] });
  }
  if (databaseConnections > 1 && places.intake >= databaseConnections) {
    throw new Error(
      `LIBREDI_API_INTAKE_AT_ONCE (${places.intake}) must be less than LIBREDI_API_DATABASE_CONNECTIONS (${databaseConnections}): the files that come in would leave no connection to the console`,
    );
  }
  return places;
}

/**
 * The time from the moment a request has its first place to the end of its answer: its body, the
 * longest route, and the reading of the answer.
 */
export const answerTimeoutMs = (limits: ApiLimits): number =>
  limits.requestTimeoutMs +
  Math.max(limits.routeTimeoutMs, SLOW_ROUTE_TIMEOUT_MS) +
  limits.downloadTimeoutMs;

/** Puts the limits in front of the server of the api, before Fastify sees a request. */
export function limitApi(server: Server, places: ApiPlaces, limits: ApiLimits): void {
  const of = (atOnce: number): PlaceLimits => ({
    atOnce,
    waiting: atOnce * WAITING_PER_PLACE,
    maxWaitMs: places.maxWaitMs,
  });
  limitRequests<RequestClass>(server, {
    classes: {
      intake: of(places.intake),
      files: { ...of(places.files), untilRead: true },
      console: of(places.console),
    },
    classOf,
    answerTimeoutMs: answerTimeoutMs(limits),
  });
}
