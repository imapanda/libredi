import { once } from "node:events";
import { type AddressInfo, connect, createServer, type Server, type Socket } from "node:net";

/*
 * Servers that fail on purpose, in the process of the test, for the failure modes of
 * docs/failure-modes.md. Neither needs a container:
 *
 * - FakePostgres speaks just enough of the protocol of PostgreSQL to let node-postgres connect and
 *   send statements, and does with each statement what the test says: answer, refuse, hang, close
 *   the connection in the middle, answer garbage.
 * - FaultyLink forwards TCP to a real server, and can refuse, freeze, slow down or cut what goes
 *   through it.
 */

/** What a fake server does with a statement. */
export type Behaviour =
  | "answer"
  /** Never answers; the connection stays open. */
  | "hang"
  /** Closes the connection with half an answer sent. */
  | "cut"
  /** Resets the connection. */
  | "reset"
  /** Answers bytes that are not the protocol. */
  | "garbage"
  /** An ErrorResponse; a FATAL one is followed by the end of the connection. */
  | { readonly sqlstate: string; readonly fatal?: boolean }
  /** Answers after a while. */
  | { readonly afterMs: number };

const int32 = (value: number) => {
  const bytes = Buffer.alloc(4);
  bytes.writeInt32BE(value);
  return bytes;
};
const message = (type: string, body: Buffer = Buffer.alloc(0)) =>
  Buffer.concat([Buffer.from(type), int32(body.length + 4), body]);
const text = (value: string) => Buffer.from(`${value}\0`);

const AUTHENTICATED = message("R", int32(0));
const KEY_DATA = message("K", Buffer.concat([int32(1), int32(2)]));
const READY = message("Z", Buffer.from("I"));
const DONE = message("C", text("SELECT 0"));
const PARSED = message("1");
const BOUND = message("2");
const NO_DATA = message("n");
const refusal = (sqlstate: string, fatal: boolean) =>
  message(
    "E",
    Buffer.concat([
      text(`S${fatal ? "FATAL" : "ERROR"}`),
      text(`V${fatal ? "FATAL" : "ERROR"}`),
      text(`C${sqlstate}`),
      text("Ma failure of the test"),
      Buffer.from([0]),
    ]),
  );

export class FakePostgres {
  /** Every statement received, in order. */
  readonly statements: string[] = [];
  /** What the server does with a statement; "answer" by default. */
  behaviour: (statement: string) => Behaviour = () => "answer";
  /** Whether a new connection is answered at all: false is a server that accepts and hangs. */
  greets = true;
  readonly #server: Server;
  readonly #sockets = new Set<Socket>();
  /** Kept once it has stopped: connecting to it is then refused. */
  port = 0;

  private constructor() {
    this.#server = createServer((socket) => this.#serve(socket));
  }

  static async start(): Promise<FakePostgres> {
    const fake = new FakePostgres();
    fake.#server.listen(0, "127.0.0.1");
    await once(fake.#server, "listening");
    fake.port = (fake.#server.address() as AddressInfo).port;
    return fake;
  }

  get url(): string {
    return `postgres://test:test@127.0.0.1:${this.port}/test`;
  }

  /** Connections open now, as the server sees them. */
  get connections(): number {
    return this.#sockets.size;
  }

  /** Ends every connection, as a restart of PostgreSQL does. */
  endAll(): void {
    for (const socket of this.#sockets) {
      socket.end(refusal("57P01", true));
    }
  }

  async stop(): Promise<void> {
    for (const socket of this.#sockets) socket.destroy();
    if (!this.#server.listening) return;
    this.#server.close();
    await once(this.#server, "close");
  }

  #serve(socket: Socket): void {
    this.#sockets.add(socket);
    socket.on("close", () => this.#sockets.delete(socket));
    socket.on("error", () => undefined);
    let started = false;
    let pending = Buffer.alloc(0);
    let parsed = "";
    socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        // The first message of a connection has no type.
        const header = started ? 5 : 4;
        if (pending.length < header) return;
        const size = pending.readInt32BE(header - 4) + header - 4;
        if (pending.length < size) return;
        const type = started ? String.fromCharCode(pending[0] as number) : "startup";
        const body = pending.subarray(header, size);
        pending = pending.subarray(size);
        if (type === "startup") {
          if (!this.greets) return;
          started = true;
          socket.write(Buffer.concat([AUTHENTICATED, KEY_DATA, READY]));
        } else if (type === "Q") {
          this.#answer(socket, body.toString("utf8", 0, body.length - 1), DONE);
        } else if (type === "P") {
          const end = body.indexOf(0);
          parsed = body.toString("utf8", end + 1, body.indexOf(0, end + 1));
        } else if (type === "S") {
          this.#answer(socket, parsed, Buffer.concat([PARSED, BOUND, NO_DATA, DONE]));
        } else if (type === "X") {
          socket.end();
        }
      }
    });
  }

  #answer(socket: Socket, statement: string, answer: Buffer): void {
    this.statements.push(statement);
    const behaviour = this.behaviour(statement);
    if (behaviour === "answer") socket.write(Buffer.concat([answer, READY]));
    else if (behaviour === "cut") socket.end(answer.subarray(0, 3));
    else if (behaviour === "reset") socket.resetAndDestroy();
    else if (behaviour === "garbage") socket.write(Buffer.from("HTTP/1.1 400 Bad Request\r\n\r\n"));
    else if (typeof behaviour === "object" && "afterMs" in behaviour) {
      setTimeout(() => socket.write(Buffer.concat([answer, READY])), behaviour.afterMs);
    } else if (typeof behaviour === "object") {
      const error = refusal(behaviour.sqlstate, behaviour.fatal === true);
      if (behaviour.fatal === true) socket.end(error);
      else socket.write(Buffer.concat([error, READY]));
    }
    // "hang": nothing.
  }
}

/** A TCP link to a real server that a test can break. */
export class FaultyLink {
  readonly #server: Server;
  readonly #pairs = new Set<{ client: Socket; target: Socket }>();
  #frozen = false;
  #refusing = false;

  private constructor(target: { host: string; port: number }) {
    this.#server = createServer((client) => {
      client.on("error", () => undefined);
      if (this.#refusing) {
        client.destroy();
        return;
      }
      const upstream = connect(target);
      upstream.on("error", () => client.destroy());
      const pair = { client, target: upstream };
      this.#pairs.add(pair);
      const forward = (from: Socket, to: Socket) => {
        from.on("data", (chunk) => {
          if (!this.#frozen) to.write(chunk);
        });
        from.on("close", () => {
          // A frozen link tells neither side that the other has left: it is kept, to be cut.
          if (this.#frozen) return;
          this.#pairs.delete(pair);
          to.destroy();
        });
      };
      forward(client, upstream);
      forward(upstream, client);
    });
  }

  /** A link to the server of `url`, and the same URL through the link. */
  static async to(url: string): Promise<{ link: FaultyLink; url: string }> {
    const target = new URL(url);
    const link = new FaultyLink({
      host: target.hostname,
      port: Number(target.port || 5432),
    });
    link.#server.listen(0, "127.0.0.1");
    await once(link.#server, "listening");
    const through = new URL(url);
    through.hostname = "127.0.0.1";
    through.port = String((link.#server.address() as AddressInfo).port);
    return { link, url: through.toString() };
  }

  /** What passes is dropped without a word, and new connections are accepted but never answered. */
  freeze(): void {
    this.#frozen = true;
  }

  /** New connections are closed at once. */
  refuse(): void {
    this.#refusing = true;
  }

  /** Cuts every connection. */
  cut(): void {
    for (const pair of this.#pairs) {
      this.#pairs.delete(pair);
      pair.client.resetAndDestroy();
      pair.target.destroy();
    }
  }

  /** Works again, for the connections to come. Those that were frozen are cut. */
  heal(): void {
    if (this.#frozen) this.cut();
    this.#frozen = false;
    this.#refusing = false;
  }

  async close(): Promise<void> {
    this.cut();
    this.#server.close();
    await once(this.#server, "close");
  }
}
