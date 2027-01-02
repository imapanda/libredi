import {
  type ArchivedIntakeRequest,
  type IntakeResult,
  IntakeService,
  type ReplayPolicy,
  type ReplayRequest,
} from "@libredi/api/intake";
import { PgIntakeUnitOfWork, PgMessageRepository } from "@libredi/api/storage";
import type pg from "pg";
import { HarnessError, type SimProcess } from "../core/simulation.ts";
import { SimPool } from "../postgres/client.ts";
import type { Database } from "../postgres/engine.ts";
import { endpoints, messages, versions } from "../postgres/schema.ts";
import type { World } from "./world.ts";

/** What the intake answers to a connector: a status, and the message when it recorded one. */
export interface IntakeAnswer {
  readonly status: number;
  readonly messageId?: string;
  /** Why it was refused, for a program. */
  readonly code?: string | undefined;
}

/** The api's pool of connections is larger; a few are enough for the files of a run. */
const CONNECTIONS = 4;

/**
 * A replica of the api, for `POST /messages/archived` and `POST /messages/{id}/replay`: the intake
 * of the service and its PostgreSQL adapters, on the simulated database. An error is answered as
 * the routes do. The configuration a replay needs is read at once, without a statement.
 */
export class SimApi {
  readonly #intake: IntakeService;
  readonly #policy: ReplayPolicy;
  readonly #database: Database;
  readonly #failed: (status: number, text: string) => void;

  constructor(world: World, process: SimProcess) {
    this.#failed = (status, text) => {
      world.simulation.note(process.name, () => text);
      if (status === 500) world.onError(process.name, text);
    };
    this.#database = world.database;
    const policy = {
      isProduction: (environment: string) => environment === "production",
      version: async (mappingId: string, number: number) =>
        [...world.database.committed(versions).values()].find(
          (row) => row.mappingId === mappingId && row.version === number,
        ),
      // The requests of a run name their versions.
      flowMappings: async () => undefined,
      // And every message of a run that is replayed has its flow (#885).
      flowsFor: async () => [],
    };
    this.#policy = policy;
    const pool = new SimPool(world.database, process, CONNECTIONS) as unknown as pg.Pool;
    const { archive, database } = world;
    this.#intake = new IntakeService({
      // The files of a run come through the connectors, which store them: the intake looks at them.
      archive: {
        put: () => Promise.reject(new HarnessError("no file of a run is sent to the api itself")),
        // biome-ignore lint/correctness/useYield: no file of a run is read by the api
        async *read() {
          throw new HarnessError("no file of a run is read by the api");
        },
        stat: async (sha256) => {
          const size = await archive.sizeOf(sha256);
          return size === undefined ? undefined : { size };
        },
      },
      messages: new PgMessageRepository(pool),
      // Read at once, without a statement: the configuration does not change during a run. Files
      // come through an endpoint, whose partner is known: there is none to check.
      endpoints: {
        endpoint: async (environment, name) =>
          [...database.committed(endpoints).values()].find(
            (row) => row.environment === environment && (row.name === name || row.id === name),
          ),
      },
      unitOfWork: new PgIntakeUnitOfWork(pool),
    });
  }

  receiveArchived(request: ArchivedIntakeRequest): Promise<IntakeAnswer> {
    return this.#answer(request.fileName ?? "a file", () => this.#intake.receiveArchived(request));
  }

  /**
   * `GET /messages` as the connectors ask it (internal/intake/intake.go, `Find`): the newest
   * message of a file received since a moment. Read at once, not by the query of the list.
   */
  async find(name: string, sha256: string, since: number): Promise<IntakeAnswer> {
    const [found] = [...this.#database.committed(messages).values()]
      .filter((row) => row.fileName === name && row.fileSha256 === sha256)
      // A time of receipt is in whole ms, unlike the calls of a run, which may take less than one.
      .filter((row) => row.replayOf === null && row.receivedAt.getTime() >= Math.floor(since))
      .sort((a, b) => b.receivedAt.getTime() - a.receivedAt.getTime());
    return found === undefined ? { status: 200 } : { status: 200, messageId: found.id };
  }

  replay(request: ReplayRequest): Promise<IntakeAnswer> {
    return this.#answer(`a replay of ${request.messageId}`, () =>
      this.#intake.replay(request, this.#policy),
    );
  }

  async #answer(what: string, run: () => Promise<IntakeResult>): Promise<IntakeAnswer> {
    try {
      const { message, replayed } = await run();
      return { status: replayed ? 200 : 201, messageId: message.id };
    } catch (error) {
      if (error instanceof HarnessError) throw error;
      const { statusCode, problemCode } = error as { statusCode?: number; problemCode?: string };
      const status = statusCode ?? 500;
      this.#failed(status, `answers ${status} for ${what}: ${String(error)}`);
      return { status, code: problemCode };
    }
  }
}

/** A replica answers requests until it is asked to stop. */
export function runApi(world: World, process: SimProcess, ready: (api: SimApi) => void) {
  ready(new SimApi(world, process));
  return new Promise<void>((resolve) =>
    process.stopping.signal.addEventListener("abort", () => resolve()),
  );
}
