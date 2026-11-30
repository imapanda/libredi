// Runs the shared entry point with a `drain`: used by drain.process.test.ts.
//
// The drain says it started, then waits for SIGUSR2 (or fails when the argument is `fail`), so that
// a test can keep the service stopping for as long as it needs and see that it waits for the drain.
import { runService } from "../run.ts";

const say = (msg: string): void => console.info(JSON.stringify({ msg }));
const released = new Promise<void>((resolve) => {
  process.on("SIGUSR2", () => resolve());
});

await runService({
  service: "fixture",
  drain: async () => {
    say("draining");
    if (process.argv[2] === "fail") {
      throw new Error("could not give the jobs back");
    }
    // A drain is waiting for something that keeps the process alive, a job or a connection: a signal handler does not.
    const alive = setInterval(() => undefined, 1000);
    await released;
    clearInterval(alive);
    say("drained");
  },
});
