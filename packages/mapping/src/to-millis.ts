import jsonata from "jsonata";

/*
 * `$toMillis()` as JSONata writes it, except for one thing: a timestamp that has a time and no
 * offset, such as "2020-01-01T00:00:00", is read as UTC. JSONata hands it to `Date.parse`, which
 * reads it in the time zone of the machine, so the same mapping gave a different number in the
 * browser, in a translator in Paris and in one in Tokyo (issue #232). The result of a mapping must
 * depend on its input alone.
 *
 * Every other call goes to JSONata's own function, through an expression of its own, so that the
 * ISO 8601 check, the picture strings and the errors stay exactly JSONata's.
 */

/** A date, a time, and nothing after the seconds but a fraction: no `Z`, no offset. */
const WITHOUT_OFFSET = /^\d{4}(?:-[01]\d)?(?:-[0-3]\d)?T[0-2]\d:[0-5]\d:[0-5]\d(?:\.\d+)?$/;

const builtin = jsonata("$toMillis(timestamp, picture)");

export async function toMillisInUtc(
  timestamp: string | undefined,
  picture?: string,
): Promise<number | undefined> {
  if (picture === undefined && typeof timestamp === "string" && WITHOUT_OFFSET.test(timestamp)) {
    return Date.parse(`${timestamp}Z`);
  }
  // What JSONata throws from here is JSONata's own error, and it says where the call is.
  return (await builtin.evaluate({ timestamp, picture })) as number | undefined;
}
