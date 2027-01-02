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
