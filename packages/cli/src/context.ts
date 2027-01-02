/** Everything the commands touch outside their arguments, so that a test can run them. */
export interface CliContext {
  readonly env: Readonly<Record<string, string | undefined>>;
  /**
   * Writes text as it is: the pieces carry their own line breaks. It may return a promise, which
   * the command waits for before it writes more, so that a slow reader slows the command down
   * instead of making it keep the whole output.
   */
  readonly stdout: (text: string) => void | Promise<void>;
  readonly stderr: (text: string) => void;
  /**
   * Writes bytes as they are, for a file in a character set other than UTF-8 (`convert`); waited
   * for like `stdout`. Without it, the commands that write bytes need an output file.
   */
  readonly stdoutBytes?: (bytes: Uint8Array) => void | Promise<void>;
  /** Reads standard input to its end, for `inspect -`. */
  readonly stdin?: () => Promise<Uint8Array>;
  /** The folder relative paths are relative to. Default: the working directory. */
  readonly cwd?: string;
  /** What time it is, for `pilot`. Default: the clock. Tests and the rehearsal have their own. */
  readonly now?: () => Date;
  /** Waits before a call that the api asked to make later; the timer by default. */
  readonly wait?: (ms: number) => Promise<void>;
  /** How `recheck` calls the API; the global fetch by default. Tests pass their own. */
  readonly fetch?: typeof fetch;
}

/** The exit status of the program; the README of the package documents them. */
export const EXIT = {
  /** Done, and for `inspect` the file has no error (warnings do not count). */
  ok: 0,
  /**
   * `inspect`: the file has errors, or holds no interchange. `test`: a fixture fails. `convert`:
   * the file is not valid, the mapping fails, or what it gives is not valid.
   */
  invalid: 1,
  /** The command line is wrong. */
  usage: 2,
  /** A file, a registry or a mapping cannot be read, or is not valid. */
  unreadable: 3,
  /** Something else went wrong: the output cannot be written, or a bug. */
  failed: 4,
} as const;
