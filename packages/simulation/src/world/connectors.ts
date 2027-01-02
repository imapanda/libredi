import { createHash } from "node:crypto";
import { deadLetterQueue, type Job } from "@libredi/queue";
import { DELIVER_QUEUE, deliverJobs, EVENTS_QUEUE, eventJobs } from "@libredi/worker/pipeline";
import { EPOCH, HarnessError, type SimProcess } from "../core/simulation.ts";
import { type SimClient, SimPool } from "../postgres/client.ts";
import type { IntakeAnswer } from "./api.ts";
import {
  FileExists,
  type FileIn,
  type IncomingFolder,
  type Listed,
  type OutgoingFolder,
} from "./outside.ts";
import type { World } from "./world.ts";

/*
 * The connectors. The service is written in Go (services/connectors), so this is a model of it,
 * step by step: the consumer of deliveries (internal/jobs/consumer.go), the push of a file
 * (internal/remote/push.go), its result (internal/service/result.go), the hook and the sweeper of
 * the SFTP gateway (internal/sftpgateway) and the watcher of a drop folder (internal/dropfolder).
 * A fault of that Go code is not found here; a fault of the protocol between the services is.
 */

const LEASE_SECONDS = 30;
const MAX_ATTEMPTS = 5;
const CONCURRENCY = 4;
const POLL_MS = 500;
const SWEEP_EVERY_MS = 5 * 60_000;
const SWEEP_AFTER_MS = 10 * 60_000;
const MAX_TRIES = 3;
const SCAN_EVERY_MS = 5_000;
/** The leases of a sweep and of a scan: twice the time between two, a minute at least. */
const SWEEP_LEASE_MS = 2 * SWEEP_EVERY_MS;
const SCAN_LEASE_MS = 60_000;
/** The deliveries of a replica that one endpoint takes at once, and how long it may be full. */
const PER_ENDPOINT = 2;
const LONGEST_BUSY_MS = 30 * 60_000;
const BUSY_MS = 5_000;
const LONGEST_GIVE_BACK_MS = 60_000;

/** An error that no other attempt would change (retry.Permanent). */
class Permanent extends Error {
  override readonly name = "Permanent";
}

/** The endpoint has all the deliveries it may take: the job waits, its attempt not counted. */
class Busy extends Error {
  readonly fullForMs: number;
  constructor(endpoint: string, fullForMs: number) {
    super(`endpoint ${endpoint} has all the deliveries it may take at once`);
    this.fullForMs = fullForMs;
  }
}

/** The harness's own errors stop the run: no retry of the model may hide them. */
const notOurs = (error: unknown): void => {
  if (error instanceof HarnessError || error instanceof TypeError) throw error;
};

interface Claim {
  readonly id: string;
  readonly attempt: number;
  readonly message: unknown;
  /** Its lease was lost, or given back: nothing more is done to the job. */
  abandoned: boolean;
  /** Its file is delivered: it is completed, never given back. */
  succeeded: boolean;
}

export async function runConnectors(world: World, process: SimProcess): Promise<void> {
  const replica = new Connectors(world, process);
  world.hooks.set(process, replica);
  process.onExit(() => world.hooks.delete(process));
  await replica.run();
}

export class Connectors {
  readonly #world: World;
  readonly #process: SimProcess;
  readonly #pool: SimPool;
  readonly #running = new Map<Claim, Promise<void>>();
  /** The deliveries under way to each endpoint, and since when one has had all it may. */
  readonly #busy = new Map<string, number>();
  readonly #fullSince = new Map<string, number>();

  constructor(world: World, process: SimProcess) {
    this.#world = world;
    this.#process = process;
    this.#pool = new SimPool(world.database, process, CONCURRENCY + 2);
  }

  get #stopping(): boolean {
    return this.#process.stopping.signal.aborted;
  }

  #roll(name: string): number {
    return this.#world.simulation.dice.roll(
      `${this.#process.name} ${name} ${this.#world.simulation.now}`,
    );
  }

  async run(): Promise<void> {
    await Promise.all([
      this.#consume(),
      ...[...this.#world.gateways.values()].map((folder) => this.#sweep(folder)),
      ...[...this.#world.drops].map(([endpoint, folder]) => this.#watch(endpoint, folder)),
    ]);
  }

  // Deliveries.

  async #consume(): Promise<void> {
    while (!this.#stopping) {
      const free = CONCURRENCY - this.#running.size;
      let claimed: Claim[] = [];
      if (free > 0) {
        try {
          claimed = await this.#claim(free);
        } catch (error) {
          notOurs(error);
        }
      }
      for (const claim of claimed) {
        if (this.#stopping) {
          // Handed over while stopping: straight back, not run.
          await this.#delay(claim, 0).catch(notOurs);
          continue;
        }
        const work = this.#work(claim).catch((error: unknown) => {
          if (error instanceof HarnessError) this.#world.simulation.break(error);
        });
        this.#running.set(claim, work);
        void work.finally(() => this.#running.delete(claim));
      }
      if (claimed.length > 0 && this.#running.size < CONCURRENCY) continue;
      const ended = this.#running.values();
      await Promise.race([this.#world.dueJob(DELIVER_QUEUE, POLL_MS), ...ended]);
    }
    // Asked to stop: the deliveries under way have 8 s to end, the others are given back.
    const all = Promise.all(this.#running.values());
    await Promise.race([all, this.#world.simulation.sleep(8_000)]);
    for (const claim of this.#running.keys()) {
      if (claim.abandoned || claim.succeeded) continue;
      claim.abandoned = true;
      await this.#delay(claim, 0).catch(notOurs);
    }
  }

  async #claim(most: number): Promise<Claim[]> {
    const { rows } = await this.#pool.query<{ msg_id: string; read_ct: number; message: unknown }>(
      "SELECT msg_id::text AS msg_id, read_ct, message FROM pgmq.read($1, $2, $3)",
      [DELIVER_QUEUE, LEASE_SECONDS, most],
    );
    return rows.map((row) => ({
      id: row.msg_id,
      attempt: row.read_ct,
      message: row.message,
      abandoned: false,
      succeeded: false,
    }));
  }

  /**
   * Extend and Release: the lease ends in `seconds`, if the claim is still held. Defer: and the
   * reading is given back (`uncount`), so that the next reader has the same attempt.
   */
  async #delay(claim: Claim, seconds: number, uncount = false): Promise<boolean> {
    const [back, read] = uncount ? [", read_ct = read_ct - 1", " AND read_ct > 0"] : ["", ""];
    const { rows } = await this.#pool.query(
      `UPDATE pgmq."q_${DELIVER_QUEUE}" SET vt = clock_timestamp() + make_interval(secs => $3)${back}
        WHERE msg_id = $1::bigint AND read_ct = $2${read} RETURNING msg_id`,
      [claim.id, claim.attempt, seconds],
    );
    return rows.length === 1;
  }

  async #work(claim: Claim): Promise<void> {
    if (claim.attempt > MAX_ATTEMPTS) {
      await this.#end(claim, "the delivery keeps stopping its worker", "WORKER_STOPPED");
      return;
    }
    const simulation = this.#world.simulation;
    let renewing: Promise<unknown> = Promise.resolve();
    const heartbeat = setInterval(
      () => {
        renewing = this.#delay(claim, LEASE_SECONDS).then(
          (kept) => {
            if (!kept) claim.abandoned = true;
          },
          (error: unknown) => {
            if (error instanceof HarnessError) simulation.break(error);
          },
        );
      },
      (LEASE_SECONDS * 1000) / 3,
    );
    try {
      let failure: unknown;
      try {
        await this.#deliver(deliverJobs.check(claim.message), claim);
      } catch (error) {
        notOurs(error);
        failure = error;
      }
      if (claim.abandoned) return;
      if (failure === undefined) {
        claim.succeeded = true;
        // Done: completed with the same claim until it is, or until the claim is lost (#428).
        for (let wait = 200; ; wait = Math.min(2 * wait, 5_000)) {
          try {
            await this.#end(claim);
            return;
          } catch (error) {
            notOurs(error);
            if (claim.abandoned) return;
            await simulation.sleep(wait);
          }
        }
      }
      clearInterval(heartbeat);
      await renewing;
      if (failure instanceof Busy && failure.fullForMs <= LONGEST_BUSY_MS) {
        this.#world.simulation.count("deliveries put off for a busy endpoint");
        const wait = Math.max(BUSY_MS, Math.min(failure.fullForMs / 10, LONGEST_GIVE_BACK_MS));
        await this.#delay(claim, (wait * (1 + this.#roll(`busy ${claim.id}`))) / 1000, true);
        return;
      }
      const reason = String(failure);
      if (failure instanceof Permanent || claim.attempt >= MAX_ATTEMPTS) {
        await this.#end(claim, reason, failure instanceof Permanent ? "CONFLICT" : "UNREACHABLE");
      } else {
        const ceiling = Math.min(60, 2 ** (claim.attempt - 1));
        await this.#delay(claim, this.#roll(`backoff ${claim.id}`) * ceiling);
      }
    } finally {
      clearInterval(heartbeat);
    }
  }

  /**
   * Complete, or DeadLetter when `reason` is given: the job goes and its result is sent in one
   * transaction, if the claim is still held.
   */
  async #end(claim: Claim, reason?: string, code?: string): Promise<void> {
    const job = claim.message as Job;
    const at = new Date().toISOString();
    const result: Job = {
      type: "transport.result",
      version: 1,
      messageId: job.messageId as string,
      environment: job.environment,
      enqueuedAt: at,
      payload: {
        deliveryId: claim.id,
        archiveSha256: job.payload["archiveSha256"],
        outcome: code === undefined ? "delivered" : "failed",
        at,
        attempt: claim.attempt,
        ...(code === undefined ? {} : { error: { code, message: "The delivery failed." } }),
      },
    };
    eventJobs.check(result);
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `DELETE FROM pgmq."q_${DELIVER_QUEUE}" WHERE msg_id = $1::bigint AND read_ct = $2 RETURNING msg_id`,
        [claim.id, claim.attempt],
      );
      if (rows.length === 1) {
        const send = (queue: string, message: unknown) =>
          client.query("SELECT pgmq.send($1, $2::jsonb)", [queue, JSON.stringify(message)]);
        if (reason !== undefined) {
          await send(deadLetterQueue(DELIVER_QUEUE), {
            id: claim.id,
            message: claim.message,
            reason,
            attempts: claim.attempt,
          });
        }
        await send(EVENTS_QUEUE, result);
      }
      await client.query("COMMIT");
    } catch (error) {
      await rollBack(client);
      throw error;
    } finally {
      client.release();
    }
  }

  /** The handler of a delivery: the file pushed to its endpoint, tried again a few times. */
  async #deliver(job: Job, claim: Claim): Promise<void> {
    const { endpoint, fileName, archiveSha256 } = job.payload as Record<string, string>;
    const folder = this.#world.destinations.get(endpoint ?? "");
    if (folder === undefined) throw new Permanent(`no destination endpoint is ${endpoint}`);
    const { now } = this.#world.simulation;
    const busy = this.#busy.get(folder.name) ?? 0;
    if (busy >= PER_ENDPOINT) {
      const since = this.#fullSince.get(folder.name) ?? now;
      this.#fullSince.set(folder.name, since);
      throw new Busy(folder.name, now - since);
    }
    this.#busy.set(folder.name, busy + 1);
    try {
      await this.#send(folder, fileName as string, archiveSha256 as string, claim);
    } finally {
      this.#busy.set(folder.name, (this.#busy.get(folder.name) ?? 1) - 1);
      this.#fullSince.delete(folder.name);
    }
  }

  async #send(folder: OutgoingFolder, name: string, sha256: string, claim: Claim): Promise<void> {
    // A drop folder is written once; the job is what tries again. A server is tried five times.
    if (folder === this.#world.erp) return this.#write(folder, name, sha256, claim);
    for (let n = 1; ; n++) {
      try {
        await this.#push(folder, name, sha256, claim);
        return;
      } catch (error) {
        notOurs(error);
        if (error instanceof Permanent || claim.abandoned || n >= 5) throw error;
        const ceiling = Math.min(15_000, 500 * 2 ** (n - 1));
        await this.#world.simulation.sleep(this.#roll(`push ${n}`) * ceiling);
      }
    }
  }

  /** A file in the folder of the ERP (internal/dropfolder): linked to its name, if it is free. */
  async #write(folder: OutgoingFolder, name: string, sha256: string, claim: Claim): Promise<void> {
    const bytes = await this.#world.archive.read(sha256);
    await folder.upload();
    if (claim.abandoned) throw new Error("the lease on the job was lost");
    try {
      await folder.rename(name, bytes);
    } catch (error) {
      if (!(error instanceof FileExists)) throw error;
      // One is there: the same file, of an attempt whose end was not recorded, or another.
      if (error.sha256 !== sha256) throw new Permanent("a different file already exists");
    }
  }

  async #push(folder: OutgoingFolder, name: string, sha256: string, claim: Claim): Promise<void> {
    // The session with the other side is closed once the lease is lost: what was not asked yet
    // never is.
    const open = () => {
      if (claim.abandoned) throw new Error("the session is closed: the lease on the job was lost");
    };
    open();
    if (await this.#delivered(folder, name, sha256)) return;
    // A server's delivery is given up when this read fails once (#808), so no fault strikes it.
    const bytes = this.#world.archive.peek(sha256);
    await folder.upload();
    open();
    try {
      await folder.rename(name, bytes);
      // Looked at once more: another file there is not ours, and no answer changes nothing.
      const found = await folder.look(name).catch((error: unknown) => notOurs(error));
      if (found !== undefined && found !== sha256) {
        throw new Permanent("another file is under that name");
      }
    } catch (error) {
      notOurs(error);
      if (error instanceof Permanent) throw error;
      open();
      // The rename may have happened with its answer lost: looked at once more, if it can be.
      if (await this.#delivered(folder, name, sha256).catch(() => false)) return;
      throw error;
    }
  }

  async #delivered(folder: OutgoingFolder, name: string, sha256: string): Promise<boolean> {
    const found = await folder.look(name);
    if (found === undefined) return false;
    if (found !== sha256) throw new Permanent("a different file already exists under that name");
    return true;
  }

  // Files that come in.

  /** POST /messages/archived, on a replica of the api that answers. */
  #record(file: {
    readonly endpoint: string;
    readonly partnerId?: string;
    readonly name: string;
    readonly sha256: string;
    readonly size: number;
    readonly key: string;
  }): Promise<IntakeAnswer> {
    return this.#world.askApi("POST archived", (api) =>
      api.receiveArchived({
        environment: this.#world.environment,
        sha256: file.sha256,
        size: file.size,
        receivedAt: new Date(),
        idempotencyKey: file.key,
        endpointId: file.endpoint,
        partnerId: file.partnerId,
        fileName: file.name,
      }),
    );
  }

  /** The hook of the SFTP gateway: 200 once the intake has the file, and only then. */
  async uploaded(
    folder: IncomingFolder,
    name: string,
    event: string,
    bytes: Uint8Array,
  ): Promise<number> {
    try {
      const sha256 = await this.#world.archive.store(bytes);
      const status = await this.#recordUpload(folder, name, sha256, bytes, `event:${event}`);
      if (isRecorded(status)) return 200;
      return isRefusal(status) ? 422 : 503;
    } catch (error) {
      notOurs(error);
      return 503;
    }
  }

  async #recordUpload(
    folder: IncomingFolder,
    name: string,
    sha256: string,
    bytes: Uint8Array,
    when: string,
  ): Promise<number> {
    const user = folder.name;
    const answer = await this.#record({
      endpoint: user,
      name: remoteName(user, name),
      sha256,
      size: bytes.byteLength,
      key: uploadKey(user, name, sha256, when),
    });
    return answer.status;
  }

  /**
   * The sweeper (internal/sftpgateway/sweep.go): the uploads whose hook call failed are sent again
   * at each sweep, and a file left in the folder itself for ten minutes too. One replica sweeps.
   */
  async #sweep(folder: IncomingFolder): Promise<void> {
    /** The sweeps that failed for a file, and those that recorded it but could not move it. */
    const tries = new Map<string, { failed: number; notMoved: number }>();
    const triesOf = ({ dir, name, at }: Listed) => {
      const id = `${dir}/${name} ${at}`;
      const known = tries.get(id) ?? { failed: 0, notMoved: 0 };
      tries.set(id, known);
      return known;
    };
    while (!this.#stopping) {
      await folder.notEmpty();
      await this.#world.simulation.sleep(SWEEP_EVERY_MS * (0.9 + 0.2 * this.#roll(folder.name)));
      const lease = `sweep ${folder.name}`;
      await this.#world.leases.hold(lease, this.#process, SWEEP_LEASE_MS, async ({ signal }) => {
        const due = (await folder.list())
          .filter(({ dir, at }) => dir === "waiting" || this.#old(at))
          .sort((a, b) => triesOf(a).failed - triesOf(b).failed || a.at - b.at);
        for (const file of due) {
          const known = triesOf(file);
          // A person must look at it: it is left alone until the service restarts.
          if (known.notMoved >= MAX_TRIES) continue;
          signal.throwIfAborted();
          known.failed++;
          const bytes = await folder.open(file).catch((error: unknown) => notOurs(error));
          if (bytes === undefined) continue;
          // The archive or the intake unavailable: the next files would get the same.
          const status = await this.#resend(folder, file, bytes);
          if (!isRecorded(status) && !isRefusal(status)) {
            throw new Error(`the intake answered ${status}`);
          }
          const to = isRecorded(status) ? "processed" : "rejected";
          this.#world.simulation.count(`files swept from ${file.dir}`);
          await folder.move(file, to).catch((error: unknown) => {
            notOurs(error);
            known.notMoved++;
          });
        }
      });
    }
  }

  #old(at: number): boolean {
    return this.#world.simulation.now - at >= SWEEP_AFTER_MS;
  }

  async #resend(folder: IncomingFolder, file: Listed, bytes: Uint8Array): Promise<number> {
    const sha256 = await this.#world.archive.store(bytes);
    if (file.dir === "waiting") {
      // The hook's own key: the api knows the upload if the hook recorded it.
      const [, event, name] = /^(\d+)-(.*)$/.exec(file.name) as unknown as [string, string, string];
      return this.#recordUpload(folder, name, sha256, bytes, `event:${event}`);
    }
    // Left in the folder, its hook call made or not: the api is asked first. Without its answer
    // the file is recorded, a duplicate at worst.
    const asked = await this.#world
      .askApi("GET messages", (api) =>
        api.find(remoteName(folder.name, file.name), sha256, EPOCH + file.at),
      )
      .catch((error: unknown) => notOurs(error));
    if (asked?.messageId !== undefined) return 200;
    const when = leftSince(file);
    if (asked === undefined) {
      this.#world.unanswered.add(
        `${folder.name} ${uploadKey(folder.name, file.name, sha256, when)}`,
      );
    }
    return this.#recordUpload(folder, file.name, sha256, bytes, when);
  }

  /** The watcher of a drop folder of the ERP: a file seen twice unchanged is taken. */
  async #watch(endpoint: string, folder: IncomingFolder): Promise<void> {
    let seen = new Map<string, number>();
    while (!this.#stopping) {
      await folder.notEmpty();
      await this.#world.simulation.sleep(SCAN_EVERY_MS * (0.9 + 0.2 * this.#roll(endpoint)));
      const lease = `folder ${endpoint}`;
      await this.#world.leases.hold(lease, this.#process, SCAN_LEASE_MS, async (held) => {
        const files = await folder.list();
        const before = seen;
        seen = new Map(files.map((file) => [file.name, file.at]));
        for (const file of files) {
          if (before.get(file.name) !== file.at) continue;
          held.signal.throwIfAborted();
          const sha256 = await this.#world.archive.store(file.bytes);
          const { status } = await this.#record({
            endpoint,
            name: file.name,
            sha256,
            size: file.bytes.byteLength,
            key: dropKey(endpoint, file),
          });
          if (!isRecorded(status)) throw new Error(`the intake answered ${status}`);
          await held.confirm();
          await folder.move(file, "processed");
        }
      });
    }
  }
}

const isRecorded = (status: number): boolean => status === 200 || status === 201;
/** An answer about the file itself: any other is about the caller, and the file is kept. */
const isRefusal = (status: number): boolean => status === 413;

/** The name of an upload as its message has it: the user, and the path. */
const remoteName = (user: string, name: string): string => `${user}:/in/${name}`;

/** The time of SFTPGo's event for an upload, in nanoseconds since 1970. */
export const eventAt = (file: FileIn): string => `${Math.floor((EPOCH + file.at) * 1000)}000`;

/** What the sweeper tells a file left in the folder by: the second it was written. */
const leftSince = (file: FileIn): string => `file:${Math.floor((EPOCH + file.at) / 1000)}`;

/**
 * The idempotency key of an upload to the SFTP gateway (internal/sftpgateway/hook.go): `when` tells
 * it from the same file uploaded again.
 */
const uploadKey = (user: string, name: string, sha256: string, when: string): string =>
  `sftp:${hashOf(`${user}\0/in/${name}\0${sha256}\0${when}`)}`;

/** The keys an upload may be recorded with: the hook's, or the one of a file left in the folder. */
export const uploadKeys = (user: string, file: FileIn): string[] =>
  [`event:${eventAt(file)}`, leftSince(file)].map((when) =>
    uploadKey(user, file.name, file.sha256, when),
  );

/** The key of a file of a drop folder (internal/service/intake.go). */
export const dropKey = (endpoint: string, file: FileIn): string => {
  const written = `file:${new Date(EPOCH + file.at).toISOString()}`;
  const fields = [file.name, written, file.sha256].map((field) => `${field.length}:${field};`);
  return `connectors:${endpoint}:${hashOf(fields.join(""))}`;
};

const hashOf = (text: string): string => createHash("sha256").update(text).digest("hex");

async function rollBack(client: SimClient): Promise<void> {
  try {
    await client.query("ROLLBACK");
  } catch (error) {
    notOurs(error);
  }
}
