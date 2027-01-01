import { type ArchivedIntakeRequest, IntakeService } from "@libredi/api/intake";
import { PgEndpointDirectory, PgIntakeUnitOfWork, PgMessageRepository } from "@libredi/api/storage";
import type pg from "pg";
import { HarnessError, type SimProcess } from "../core/simulation.ts";
import { SimPool } from "../postgres/client.ts";
import type { World } from "./world.ts";

/** What the intake answers to a connector: a status, and the message when it recorded one. */
export interface IntakeAnswer {
  readonly status: number;
  readonly messageId?: string;
}

/** The api's pool of connections is larger; a few are enough for the files of a run. */
const CONNECTIONS = 4;

/**
 * A replica of the api, for `POST /messages/archived` alone: the intake of the service and its
 * PostgreSQL adapters, on the simulated database. An error is answered as the routes do.
 */
export class SimApi {
  readonly #intake: IntakeService;
  readonly #failed: (status: number, text: string) => void;

  constructor(world: World, process: SimProcess) {
    this.#failed = (status, text) => {
      world.simulation.note(process.name, () => text);
      if (status === 500) world.onError(process.name, text);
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

  async receiveArchived(request: ArchivedIntakeRequest): Promise<IntakeAnswer> {
    try {
      const { message, replayed } = await this.#intake.receiveArchived(request);
      return { status: replayed ? 200 : 201, messageId: message.id };
    } catch (error) {
      if (error instanceof HarnessError) throw error;
      const code = (error as { statusCode?: unknown }).statusCode;
      const status = typeof code === "number" ? code : 500;
      this.#failed(status, `answers ${status} for ${request.fileName}: ${String(error)}`);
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
