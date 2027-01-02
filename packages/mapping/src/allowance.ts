/**
 * The time a document has. On a machine that has too much to do, a second on the clock can be a tenth
 * of a second of work, and a document that is refused for it is refused for good, though nothing is
 * wrong with it. So when its time on the clock is over, what the processor spent on it decides, where
 * that is known: the document goes on until it has had its time.
 */
export class Allowance {
  /** The time it has, in milliseconds. */
  readonly ms: number;
  readonly #spent: (() => number) | undefined;
  readonly #before: number;
  #until: number;

  /** `spent`: the time of a processor this thread or process has used so far, in milliseconds. */
  constructor(ms: number, spent?: () => number) {
    this.ms = ms;
    this.#spent = spent;
    this.#before = spent?.() ?? 0;
    this.#until = Date.now() + ms;
  }

  /** Whether the time is over. Asked at every step: it costs a look at the clock until it may be. */
  isOver(): boolean {
    const now = Date.now();
    if (now <= this.#until) return false;
    if (this.#spent === undefined) return true;
    const left = this.ms - (this.#spent() - this.#before);
    if (left <= 0) return true;
    this.#until = now + left;
    return false;
  }
}
