import type { FastifyReply, FastifyRequest } from "fastify";
import { sendProblem } from "./problem.ts";

/**
 * Places for the requests that hold a file: at most `total` at once in a replica, `perToken` of
 * them for one token, so that one token cannot hold them all.
 *
 * A place belongs to the response: it is given back when the response ends, and when its connection
 * closes before that, whoever closes it and whenever. Fastify's `onResponse` is not enough, as it
 * never runs for a client that left after sending its request, and that place would be lost until
 * the replica restarts. It is kept longer for the work that outlives the response ({@link during}).
 */
export class Places {
  readonly total: number;
  readonly perToken: number;
  readonly #maxMs: number | undefined;
  readonly #ofToken = new Map<string, number>();
  /** What still keeps the place of each request, and how to say that one of it has ended. */
  readonly #ends = new WeakMap<FastifyRequest, { count: number; end: () => void }>();
  #taken = 0;

  /**
   * `maxMs` is how long a place may be held: past it the connection is cut, so that clients that
   * stop reading, or read a byte at a time, do not keep the places of the others.
   */
  constructor(total: number, perToken: number, maxMs?: number) {
    this.total = total;
    this.perToken = perToken;
    this.#maxMs = maxMs;
  }

  /**
   * Takes a place for the request, or answers it: 503 with Retry-After when the replica or the
   * token has none left. Nothing is awaited, so a connection that closes later gives the place
   * back, and one closed already takes none. True when the request goes on.
   */
  take(
    request: FastifyRequest,
    reply: FastifyReply,
    /** What the replica and the token do with the files: "receives" and "sends", for uploads. */
    verbs: { readonly replica: string; readonly token: string },
  ): boolean {
    if (request.raw.aborted || request.socket.destroyed) {
      // Gone while its token was checked: nothing to answer, and no place to take.
      reply.hijack();
      request.raw.destroy();
      return false;
    }
    const token = request.token?.id ?? "";
    const ofToken = this.#ofToken.get(token) ?? 0;
    const refused =
      this.#taken >= this.total
        ? `This replica ${verbs.replica} ${this.total} files at once already.`
        : ofToken >= this.perToken
          ? `A token ${verbs.token} ${this.perToken} files at once to a replica.`
          : undefined;
    if (refused !== undefined) {
      reply.header("retry-after", "5");
      sendProblem(request, reply, 503, {
        code: "OVERLOADED",
        detail: `${refused} Retry in 5 seconds.`,
      });
      return false;
    }
    this.#taken += 1;
    this.#ofToken.set(token, ofToken + 1);
    const limit =
      this.#maxMs === undefined
        ? undefined
        : setTimeout(() => {
            request.log.warn({ maxMs: this.#maxMs }, "answer cut: its client took too long");
            reply.raw.destroy();
          }, this.#maxMs).unref();
    const held = {
      // The response.
      count: 1,
      end: () => {
        held.count -= 1;
        if (held.count > 0) return;
        clearTimeout(limit);
        this.#taken -= 1;
        const left = (this.#ofToken.get(token) ?? 1) - 1;
        if (left > 0) this.#ofToken.set(token, left);
        else this.#ofToken.delete(token);
      },
    };
    this.#ends.set(request, held);
    let over = false;
    const answered = () => {
      if (over) return;
      over = true;
      held.end();
    };
    reply.raw.once("finish", answered);
    reply.raw.once("close", answered);
    return true;
  }

  /**
   * Keeps the place of a request until `work` settles, even if its client leaves before: what the
   * place stands for (a file being written, a transaction) is still there. It returns `work`.
   */
  during<T>(request: FastifyRequest, work: Promise<T>): Promise<T> {
    const held = this.#ends.get(request);
    if (held !== undefined && held.count > 0) {
      held.count += 1;
      work.then(held.end, held.end);
    }
    return work;
  }
}
