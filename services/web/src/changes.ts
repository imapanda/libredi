/** JSON with sorted keys, so that two equal values print the same. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * What a form changes of a record: the fields that are not as they were when it opened. Only they
 * are sent, so that saving a form opened an hour ago does not undo what another person changed
 * meanwhile, such as an endpoint turned off. Undefined when there is nothing to send: a change that
 * changes nothing would still be written in the audit log.
 */
export function changesOf<T extends object>(
  before: { readonly [K in keyof T]: unknown },
  after: T,
): Partial<T> | undefined {
  const changes = Object.fromEntries(
    Object.entries(after).filter(
      ([key, value]) => canonical(value) !== canonical(before[key as keyof T]),
    ),
  ) as Partial<T>;
  return Object.keys(changes).length === 0 ? undefined : changes;
}

/**
 * What a form holds once the record it was `opened` with is another one, `now`: what was changed in
 * the form stays, and the rest follows the record. With the fields someone else changed, and those
 * both did, to another value.
 */
export function rebased<T extends object>(
  held: T,
  opened: T,
  now: T,
): {
  readonly held: T;
  readonly theirs: readonly (keyof T & string)[];
  readonly both: readonly (keyof T & string)[];
} {
  const keys = [
    ...new Set([...Object.keys(now), ...Object.keys(opened), ...Object.keys(held)]),
  ] as (keyof T & string)[];
  const differ = (a: unknown, b: unknown) => canonical(a) !== canonical(b);
  const theirs = keys.filter((key) => differ(now[key], opened[key]));
  const mine = (key: keyof T) => differ(held[key], opened[key]);
  return {
    held: Object.fromEntries(
      keys
        .map((key) => [key, mine(key) ? held[key] : now[key]] as const)
        .filter(([, value]) => value !== undefined),
    ) as T,
    theirs,
    both: theirs.filter((key) => mine(key) && differ(held[key], now[key])),
  };
}
