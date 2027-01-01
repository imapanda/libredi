// Runs the shared entry point as a real process: used by run.process.test.ts.
//
// With the argument `hold`, a request to /hold is not answered until the process gets SIGUSR2, so
// that a test can keep the service draining after SIGTERM for as long as it needs.
import { createServer, type ServerResponse } from "node:http";
import { runService } from "../run.ts";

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
} else {
  await runService({ service: "fixture" });
}
