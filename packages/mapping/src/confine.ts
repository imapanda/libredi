/**
 * What is left in a worker process after Node.js has refused it files, processes and the network
 * (see `confinement` in pool.ts): it could still signal the processes of the same user, the service
 * that started it first of all. `kill` stops one, and a signal or `_debugProcess` opens the
 * debugger of another.
 */
const REACHES_OTHERS = ["kill", "_kill", "_debugProcess", "_debugEnd", "report"] as const;

/** Takes from a worker process the functions by which it could act on another one. */
export function confine(target: object): void {
  for (const name of REACHES_OTHERS) {
    Object.defineProperty(target, name, { value: undefined, writable: false, configurable: false });
  }
}
