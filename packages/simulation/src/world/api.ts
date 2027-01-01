import {
  type ArchivedIntakeRequest,
  type IntakeResult,
  IntakeService,
  type ReplayPolicy,
  type ReplayRequest,
} from "@libredi/api/intake";
import { PgEndpointDirectory, PgIntakeUnitOfWork, PgMessageRepository } from "@libredi/api/storage";
import type pg from "pg";
import { HarnessError, type SimProcess } from "../core/simulation.ts";
import { SimPool } from "../postgres/client.ts";
import { versions } from "../postgres/schema.ts";
import type { World } from "./world.ts";

/** What the intake answers to a connector: a status, and the message when it recorded one. */
export interface IntakeAnswer {
  readonly status: number;
  readonly messageId?: string;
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
  readonly #failed: (status: number, text: string) => void;

  constructor(world: World, process: SimProcess) {
    this.#failed = (status, text) => {
      world.simulation.note(process.name, () => text);
      if (status === 500) world.onError(process.name, text);
    };
    this.#policy = {
      isProduction: (environment) => environment === "production",
      version: async (mappingId, number) =>
        [...world.database.committed(versions).values()].find(
          (row) => row.mappingId === mappingId && row.version === number,
        ),
      // The requests of a run name their versions.
      flowMappings: async () => undefined,
    };
    const pool = new SimPool(world.database, process, CONNECTIONS) as unknown as pg.Pool;
    const { archive } = world;
    this.#intake = new IntakeService({
      archive: {
        put: async (content) => {
          const sha256 = await archive.store(content);
          return { sha256, size: content.byteLength, created: true };
        },
        async *read(sha256) {
          yield await archive.read(sha256);
        },
        stat: async (sha256) => {
          const size = await archive.sizeOf(sha256);
          return size === undefined ? undefined : { size };
        },
      },
      messages: new PgMessageRepository(pool),
      endpoints: new PgEndpointDirectory(pool),
      unitOfWork: new PgIntakeUnitOfWork(pool),
    });
  }

  receiveArchived(request: ArchivedIntakeRequest): Promise<IntakeAnswer> {
    return this.#answer(request.fileName ?? "a file", () => this.#intake.receiveArchived(request));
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
      const code = (error as { statusCode?: unknown }).statusCode;
      const status = typeof code === "number" ? code : 500;
      this.#failed(status, `answers ${status} for ${what}: ${String(error)}`);
      return { status };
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
