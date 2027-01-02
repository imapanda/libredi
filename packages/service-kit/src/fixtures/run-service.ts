// Runs the shared entry point as a real process: used by run.process.test.ts.
//
// With the argument `hold`, a request to /hold is not answered until the process gets SIGUSR2, so
// that a test can keep the service draining after SIGTERM for as long as it needs; DRAIN_MS makes
// the drain shorter than that. With `start`, the work of the service waits for a database that
// answers once the process gets SIGUSR2; with `start-fails`, it cannot start.
import { createServer, type ServerResponse } from "node:http";
import { createLogger } from "../log.ts";
import { runService, SHUTDOWN_MS } from "../run.ts";
import { waitFor } from "../startup.ts";

const say = (msg: string): void => console.info(JSON.stringify({ msg }));

if (process.argv[2] === "hold") {
  const held: ServerResponse[] = [];
  process.on("SIGUSR2", () => {
    for (const response of held.splice(0)) {
      response.end("released");
    }
    say("released");
  });
  await runService({
    service: "fixture",
    shutdownMs: {
      ...SHUTDOWN_MS,
      drain: Number(process.env["DRAIN_MS"] ?? SHUTDOWN_MS.drain),
    },
    createServer: () =>
      createServer((request, response) => {
        if (request.url === "/hold") {
          held.push(response);
          say("holding");
          return;
        }
        response.end("ok");
      }),
  });
} else if (process.argv[2] === "reject" || process.argv[2] === "reject-exit") {
  // A request to /reject leaves a failed promise that nothing waits for.
  await runService({
    service: "fixture",
    onUnhandledRejection: process.argv[2] === "reject-exit" ? "exit" : "log",
    createServer: () =>
      createServer((request, response) => {
        if (request.url === "/reject") {
          void Promise.reject(new TypeError("lost"));
        }
        response.end("ok");
      }),
  });
} else if (process.argv[2] === "start" || process.argv[2] === "start-fails") {
  const fails = process.argv[2] === "start-fails";
  let answers = false;
  process.on("SIGUSR2", () => {
    answers = true;
  });
  await runService({
    service: "fixture",
    start: async (signal) => {
      await waitFor(
        async () => {
          if (fails) throw new Error("no such setting");
          if (!answers) throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
        },
        {
          what: "database",
          logger: createLogger({ service: "fixture" }),
          mayPass: (error) => (error as { code?: string }).code === "ECONNREFUSED",
          signal,
        },
      );
    },
    onClose: async () => say("closed"),
  });
} else {
  await runService({ service: "fixture" });
}
