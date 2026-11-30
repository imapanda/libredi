import { type ChildProcess, spawn } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { checkHealth } from "./run.ts";

const fixture = fileURLToPath(new URL("./fixtures/run-service-drain.ts", import.meta.url));
const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) {
    child.kill("SIGKILL");
  }
});

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  if (typeof address !== "object" || address === null) throw new Error("no port");
  return address.port;
}

/** The service as a process, and what it says: the test goes on from that, not from a delay. */
function run(args: string[] = []) {
  return freePort().then((port) => {
    const child = spawn(process.execPath, [fixture, ...args], {
      env: { PATH: process.env["PATH"] ?? "", PORT: String(port) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    let stdout = "";
    let stderr = "";
    const waiting: { text: string; resolve: () => void }[] = [];
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      for (const waiter of waiting.splice(0)) {
        if (stdout.includes(waiter.text)) waiter.resolve();
        else waiting.push(waiter);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    const says = (text: string): Promise<void> =>
      Promise.race([
        new Promise<void>((resolve) => {
          if (stdout.includes(text)) resolve();
          else waiting.push({ text, resolve });
        }),
        exit.then(({ code, signal }) => {
          throw new Error(
            `the service exited (${code ?? signal}) before it said ${text}: ${stderr}`,
          );
        }),
      ]);
    return { child, exit, says, port, stdout: () => stdout };
  });
}

describe("a service with a drain", () => {
  it("calls it when it is told to stop, and exits only when it is done", async () => {
    const service = await run();
    await service.says('"msg":"listening"');
    expect(await checkHealth(service.port)).toBe(true);

    service.child.kill("SIGTERM");
    await service.says('"msg":"draining"');
    // The server has stopped taking connections, and the process stays until the drain is done.
    await service.says('"msg":"shutting down"');
    let exited = false;
    void service.exit.then(() => {
      exited = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(exited).toBe(false);

    service.child.kill("SIGUSR2");
    await service.says('"msg":"drained"');
    expect(await service.exit).toEqual({ code: 0, signal: null });
  });

  it("exits with status 1 when the drain fails, and says so", async () => {
    const service = await run(["fail"]);
    await service.says('"msg":"listening"');
    service.child.kill("SIGTERM");
    expect(await service.exit).toEqual({ code: 1, signal: null });
    expect(service.stdout()).toContain('"msg":"shutdown failed"');
    expect(service.stdout()).toContain("could not give the jobs back");
  });
});
