import { type ChildProcess, spawn } from "node:child_process";
import { createServer } from "node:net";

/*
 * For the tests of the services: a service as its container runs it, in a process of its own, told
 * to stop with a real signal. A test goes on from what the process says about itself, not from a
 * delay.
 */

/** A port that was free a moment ago. */
export async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  if (typeof address !== "object" || address === null) throw new Error("no port");
  return address.port;
}

export interface ServiceProcess {
  readonly child: ChildProcess;
  /** How it ended. */
  readonly exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** Everything it wrote, on both outputs. */
  output(): string;
  /** Resolves once it has written `text`, and fails if it exits first. */
  says(text: string): Promise<void>;
}

/** Runs `node <main>` with this environment and PATH only. Kill it at the end of the test. */
export function runServiceProcess(
  main: string,
  env: Readonly<Record<string, string>>,
  args: readonly string[] = [],
): ServiceProcess {
  const child = spawn(process.execPath, [main, ...args], {
    env: { PATH: process.env["PATH"] ?? "", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const waiting = new Set<() => void>();
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      for (const look of [...waiting]) look();
    });
  }
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    // "close" and not "exit": what it wrote last has been read.
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  const says = (text: string) =>
    Promise.race([
      new Promise<void>((resolve) => {
        const look = () => {
          if (!output.includes(text)) return;
          waiting.delete(look);
          resolve();
        };
        waiting.add(look);
        look();
      }),
      exit.then(({ code, signal }) => {
        if (output.includes(text)) return;
        throw new Error(`the service ended (${code ?? signal}) before it said ${text}: ${output}`);
      }),
    ]);
  return { child, exit, output: () => output, says };
}
