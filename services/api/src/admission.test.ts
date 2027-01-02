import { type IncomingMessage, request } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  type ApiPlaces,
  answerTimeoutMs,
  classOf,
  DEFAULT_PLACES,
  intakePlaces,
  limitApi,
  PLACE_VARIABLES,
  placesFromEnv,
} from "./admission.ts";
import { buildApp } from "./app.ts";
import { InMemoryTokenRepository } from "./auth/repository.ts";
import { TokenService } from "./auth/service.ts";
import { type ApiLimits, DEFAULT_LIMITS, SLOW_ROUTE_TIMEOUT_MS } from "./limits.ts";
import { IntakeService, UnknownPartner } from "./messages/intake.ts";
import {
  MemoryDuplicateCheck,
  MemoryIntakeArchive,
  MemoryIntakeUnitOfWork,
  MemoryProcessingQueue,
} from "./messages/ports.ts";
import { MemoryMessageRepository } from "./messages/repository.ts";
import { createApiServer } from "./server.ts";

const cleanups: (() => Promise<unknown> | undefined)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("the classes of requests", () => {
  it.each([
    ["POST", "/messages", "intake"],
    ["POST", "/messages/archived", "intake"],
    ["GET", "/messages", "console"],
    ["GET", "/messages/0190/content", "files"],
    ["GET", `/messages/0190/files/${"a".repeat(64)}`, "files"],
    ["GET", "/messages/0190/history", "console"],
    ["POST", "/environments/test/messages/0190/replay", "console"],
    ["GET", "/no-such-route", "console"],
  ])("%s %s is %s", (method, path, expected) => {
    expect(classOf(method, path)).toBe(expected);
  });

  it("give every route that receives a file, and every one that sends one, a class of its own", async () => {
    // A route added later that is handed files must be thought of here.
    const routes: { method: string; url: string }[] = [];
    const app = buildApp({
      onRoute: (route) => {
        for (const method of [route.method].flat()) routes.push({ method, url: route.url });
      },
    });
    await app.ready();
    const classes = new Map<string, string[]>();
    for (const { method, url } of routes) {
      const label = classOf(method, url.replaceAll(/:[^/]+/g, "x"));
      if (label !== "console")
        classes.set(label, [...(classes.get(label) ?? []), `${method} ${url}`]);
    }
    expect(classes.get("intake")?.sort()).toEqual(["POST /messages", "POST /messages/archived"]);
    expect(classes.get("files")?.sort()).toEqual([
      "GET /messages/:id/content",
      "GET /messages/:id/files/:sha256",
    ]);
  });
});

describe("the places from the environment", () => {
  it("keeps the defaults when the variables are unset or empty", () => {
    expect(placesFromEnv({}, 10)).toEqual(DEFAULT_PLACES);
    const empty = Object.fromEntries(Object.keys(PLACE_VARIABLES).map((name) => [name, ""]));
    expect(placesFromEnv(empty, 10)).toEqual(DEFAULT_PLACES);
  });

  it("leaves connections to the console whatever the size of the pool", () => {
    for (const connections of [2, 3, 4, 5, 10, 40, 100]) {
      expect(intakePlaces(connections)).toBeGreaterThanOrEqual(1);
      expect(intakePlaces(connections)).toBeLessThan(connections);
      expect(placesFromEnv({}, connections).intake).toBe(intakePlaces(connections));
    }
    expect(intakePlaces(1)).toBe(1);
  });

  it("takes each variable that is set", () => {
    expect(
      placesFromEnv(
        {
          LIBREDI_API_INTAKE_AT_ONCE: "9",
          LIBREDI_API_FILES_AT_ONCE: "2",
          LIBREDI_API_REQUESTS_AT_ONCE: "64",
          LIBREDI_API_MAX_WAIT_MS: "500",
        },
        10,
      ),
    ).toEqual({ intake: 9, files: 2, console: 64, maxWaitMs: 500 });
  });

  it.each(Object.keys(PLACE_VARIABLES))("refuses a wrong %s", (name) => {
    for (const value of ["0", "-1", "1.5", "ten", "1000000"]) {
      expect(() => placesFromEnv({ [name]: value }, 10)).toThrow(
        `${name} must be a whole number from 1 to`,
      );
    }
  });

  it("stops the api at start-up rather than let the intake take every connection", async () => {
    expect(() => placesFromEnv({ LIBREDI_API_INTAKE_AT_ONCE: "10" }, 10)).toThrow(
      /must be less than LIBREDI_API_DATABASE_CONNECTIONS \(10\)/,
    );
    await expect(
      createApiServer(
        { LIBREDI_API_INTAKE_AT_ONCE: "4", LIBREDI_API_DATABASE_CONNECTIONS: "4" },
        false,
      ),
    ).rejects.toThrow(/would leave no connection to the console/);
  });
});

/** The api on a real port, whose routes of the test end when the test says so. */
async function setup(
  places: Partial<ApiPlaces>,
  limits: Partial<ApiLimits> = {},
  intake?: IntakeService,
) {
  const tokens = new TokenService(new InMemoryTokenRepository());
  const { secret } = await tokens.create({ name: "partner", role: "operator" });
  const running: { url: string; end: () => void }[] = [];
  const waiters: { count: number; resolve: () => void }[] = [];
  const hold = (url: string) =>
    new Promise<{ ok: boolean }>((resolve) => {
      running.push({ url, end: () => resolve({ ok: true }) });
      for (const waiter of waiters.splice(0)) {
        if (running.length >= waiter.count) waiter.resolve();
        else waiters.push(waiter);
      }
    });
  const effective = {
    ...DEFAULT_LIMITS,
    requestsPerMinute: 1_000_000,
    requestsPerMinutePerToken: 1_000_000,
    ...limits,
  };
  /** An intake that works on each file, once received, for as long as the test wants. */
  class HeldIntake extends IntakeService {
    override async receive(): Promise<never> {
      await hold("intake");
      throw new UnknownPartner("The test ended the intake of this file.");
    }
  }
  const app = buildApp({
    tokens,
    limits: effective,
    intake: intake ?? new HeldIntake(),
    v1Routes: (scope) => {
      scope.get("/test/held", { config: { access: "viewer" } }, (request) => hold(request.url));
      scope.post("/test/echo", { config: { access: "viewer" } }, (request) => request.body);
    },
  });
  await app.ready();
  limitApi(app.server, { ...DEFAULT_PLACES, ...places }, effective);
  await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    for (const { end } of running) end();
    app.server.closeAllConnections();
    await app.close();
  });
  const port = (app.server.address() as AddressInfo).port;
  const call = (
    path: string,
    options: { method?: string; headers?: Record<string, string>; body?: string | Readable } = {},
  ) => {
    const outgoing = request({
      port,
      host: "127.0.0.1",
      path,
      method: options.method ?? "GET",
      headers: { authorization: `Bearer ${secret}`, ...options.headers },
      agent: false,
    });
    const answer = new Promise<{
      status: number;
      headers: IncomingMessage["headers"];
      json: Record<string, unknown>;
    }>((resolve, reject) => {
      outgoing.once("error", reject);
      outgoing.once("response", (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          body += chunk;
        });
        response.once("error", reject);
        response.once("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            json: JSON.parse(body === "" ? "{}" : body),
          }),
        );
      });
    });
    if (typeof options.body === "object") {
      outgoing.flushHeaders();
      options.body.pipe(outgoing);
    } else outgoing.end(options.body);
    return { answer, leave: () => outgoing.destroy() };
  };
  const given = (count: number) =>
    new Promise<void>((resolve) => {
      if (running.length >= count) resolve();
      else waiters.push({ count, resolve });
    });
  return { call, given, running, port };
}

const INTAKE = "/messages?environment=test&partnerId=1";

/** A body of 1,000 bytes announced, of which nothing comes until the test ends it. */
function slowly(call: Awaited<ReturnType<typeof setup>>["call"], path: string, token = true) {
  const body = new Readable({ read() {} });
  const sent = call(path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "content-length": "1000",
      ...(token ? {} : { authorization: "" }),
    },
    body,
  });
  sent.answer.catch(() => {});
  cleanups.push(async () => sent.leave());
  return { ...sent, end: () => void body.push(JSON.stringify({ text: "x".repeat(989) })) };
}

/** Asks until it is so: for what has no event to wait for. */
async function until(condition: () => Promise<boolean>): Promise<void> {
  while (!(await condition())) await new Promise((resolve) => setTimeout(resolve, 5));
}

describe("the api under a flood", () => {
  it("refuses what it cannot handle with the problem the contract documents, and does the rest", async () => {
    // A long wait: on a busy machine, the ones that wait are not refused for that.
    const { call, given, running } = await setup({ console: 2, maxWaitMs: 10_000 });
    const calls = Array.from(
      { length: 100 },
      () => call("/test/held", { headers: { "x-request-id": "flood-1" } }).answer,
    );
    await given(2);
    let refused = 0;
    await new Promise<void>((resolve) => {
      for (const answer of calls) {
        void answer.then((value) => {
          if (value.json["code"] === "OVERLOADED") refused += 1;
          // Two have a place, eight wait, and ninety are refused before anything ends.
          if (refused === 90) resolve();
        });
      }
    });
    expect(running).toHaveLength(2);
    for (let ended = 0; ended < 10; ended++) {
      running[ended]?.end();
      await given(Math.min(10, 3 + ended));
    }
    const answers = await Promise.all(calls);
    expect(answers.filter((answer) => answer.status === 200)).toHaveLength(10);
    const refusal = answers.find((answer) => answer.status === 503);
    expect(refusal?.headers["content-type"]).toBe("application/problem+json; charset=utf-8");
    expect(refusal?.headers["x-request-id"]).toBe("flood-1");
    expect(refusal?.json).toMatchObject({
      type: "about:blank",
      title: "Service Unavailable",
      status: 503,
      code: "OVERLOADED",
      requestId: "flood-1",
    });
    expect(Number(refusal?.headers["retry-after"])).toBeGreaterThanOrEqual(1);
  });

  it("answers the console and the probes while partners' files take every place of theirs", async () => {
    const { call, given, running } = await setup({ intake: 2, maxWaitMs: 200 });
    const flood = Array.from({ length: 2 }, () => call(INTAKE, { method: "POST", body: "UNB" }));
    await given(2);
    const more = Array.from({ length: 50 }, (_, n) =>
      // However it is written, the path is that of the intake.
      call(n % 2 === 0 ? INTAKE : INTAKE.replaceAll("m", "%6d"), { method: "POST", body: "UNB" }),
    );
    for (const { answer } of more) {
      expect((await answer).json).toMatchObject({ status: 503, code: "OVERLOADED" });
    }
    expect(running).toHaveLength(2);
    expect((await call("/healthz").answer).status).toBe(200);
    expect((await call("/readyz").answer).status).toBe(200);
    expect((await call("/messages?environment=test").answer).status).toBe(200);
    for (const { end } of running) end();
    for (const { answer } of flood) expect((await answer).status).toBe(422);
  });

  it("keeps no place for the files that wait for another of their partner", async () => {
    const archive = new MemoryIntakeArchive();
    const messages = new MemoryMessageRepository();
    const memory = new MemoryIntakeUnitOfWork({
      duplicates: new MemoryDuplicateCheck(),
      messages,
      queue: new MemoryProcessingQueue(),
    });
    /** The first file recorded, one of partner 1, takes as long as the test wants. */
    let end: () => void = () => {};
    const first = new Promise<void>((resolve) => {
      end = resolve;
    });
    let recording = 0;
    const intake = new IntakeService({
      archive,
      messages,
      unitOfWork: {
        run: async (work) => {
          recording += 1;
          if (recording === 1) await first;
          return memory.run(work);
        },
      },
    });
    cleanups.push(async () => end());
    const { call } = await setup({ intake: 2, maxWaitMs: 10_000 }, {}, intake);
    const handOver = async (partnerId: string, name: string) => {
      const { sha256, size } = await archive.put(Buffer.from(name));
      return call("/messages/archived", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          environment: "test",
          archiveSha256: sha256,
          size,
          receivedAt: new Date().toISOString(),
          idempotencyKey: name,
          partnerId,
          remoteName: name,
        }),
      }).answer;
    };
    // Nine and one more: as many as the two places and the eight that may wait for one.
    const flood = Array.from({ length: 9 }, (_, n) => handOver("1", `flood-${n}.edi`));
    await until(async () => recording === 1);
    // Eight wait for the first one, which has one of the two places: the other is for a partner
    // with nothing else on its way.
    for (let n = 0; n < 5; n++) {
      expect((await handOver("2", `other-${n}.edi`)).status).toBe(201);
    }
    expect(recording).toBe(6);
    end();
    // A file whose turn takes more than five seconds to come, on a busy machine, is told to retry.
    const answers = await Promise.all(flood);
    expect(answers.some(({ status }) => status === 201)).toBe(true);
    for (const { status, json } of answers) {
      expect(status === 201 ? "recorded" : json["code"]).toMatch(/^(recorded|PARTNER_BUSY)$/);
    }
  });

  it("goes on while clients send their requests slowly: they take no place meanwhile", async () => {
    const { call } = await setup({ console: 2, intake: 1, maxWaitMs: 200 });
    const slow = Array.from({ length: 20 }, () => slowly(call, "/test/echo"));
    const files = Array.from({ length: 2 }, () => slowly(call, INTAKE));
    // The slow ones are in: another request, twice as many as there are places, is answered.
    for (let n = 0; n < 10; n++) {
      const answers = await Promise.all(Array.from({ length: 4 }, () => call("/auth/me").answer));
      expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200, 200]);
    }
    // And once a slow one has sent its request, it is answered as any other.
    for (const { end, answer } of slow) {
      end();
      expect((await answer).json).toEqual({ text: "x".repeat(989) });
    }
    expect(files).toHaveLength(2);
  });

  it("puts a request whose body has come ahead of the ones that wait", async () => {
    const { call, given, running } = await setup({ console: 1, maxWaitMs: 10_000 });
    const slow = slowly(call, "/test/echo");
    // Its token is checked, and it has given its place back: the next one has it.
    const held = call("/test/held?first");
    await given(1);
    const waiting = Array.from({ length: 4 }, (_, n) => call(`/test/held?waits-${n}`).answer);
    await until(async () => (await call("/auth/me").answer).json["code"] === "OVERLOADED");
    slow.end();
    await new Promise((resolve) => setTimeout(resolve, 50));
    running[0]?.end();
    expect((await slow.answer).status).toBe(200);
    expect((await held.answer).status).toBe(200);
    for (let n = 1; n <= 4; n++) {
      await given(n + 1);
      running[n]?.end();
    }
    for (const answer of await Promise.all(waiting)) expect(answer.status).toBe(200);
  });

  it("answers a path no route has before its body comes, whoever asks", async () => {
    const { call } = await setup({});
    const nobody = await slowly(call, "/nowhere", false).answer;
    expect(nobody).toMatchObject({ status: 404, json: { title: "Not Found" } });
    expect((await slowly(call, "/test/echo", false).answer).status).toBe(401);
  });

  it("does not let a client that gives up make room while its request still runs", async () => {
    const { call, given, running } = await setup({ console: 1, maxWaitMs: 100 });
    const impatient = call("/test/held?first");
    impatient.answer.catch(() => {});
    await given(1);
    impatient.leave();
    // Its handler goes on: the place is still taken, and the next request waits, then is refused.
    expect((await call("/test/held?second").answer).status).toBe(503);
    expect(running).toHaveLength(1);
    running[0]?.end();
    const third = call("/test/held?third").answer;
    await given(2);
    running[1]?.end();
    expect((await third).status).toBe(200);
  });

  it("keeps the place of a route that ran out of time, which still runs, and says it may complete", async () => {
    const { call, given, running } = await setup(
      { console: 1, maxWaitMs: 100 },
      { routeTimeoutMs: 50 },
    );
    const late = await call("/test/held").answer;
    expect(late.status).toBe(503);
    expect(late.json).toMatchObject({ code: "ROUTE_TIMEOUT" });
    expect((await call("/auth/me").answer).json).toMatchObject({ code: "OVERLOADED" });
    running[0]?.end();
    await given(1);
    expect((await call("/auth/me").answer).status).toBe(200);
  });
});

describe("the time a request may take", () => {
  it("is above what its body and the longest route take together", () => {
    expect(answerTimeoutMs(DEFAULT_LIMITS)).toBeGreaterThan(
      DEFAULT_LIMITS.requestTimeoutMs + SLOW_ROUTE_TIMEOUT_MS,
    );
    expect(answerTimeoutMs({ ...DEFAULT_LIMITS, routeTimeoutMs: 600_000 })).toBeGreaterThan(
      630_000,
    );
  });
});
