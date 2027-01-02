import { z } from "zod";
import { ConfigurationError } from "./service.ts";

/*
 * The lists of the configuration, a page at a time (#702, #838): by name, then by id for the flows
 * that share one. Without `limit` a list is whole, as it was: a client of before the pages, which
 * does not ask for the next one, never takes a part for the whole.
 */

/** Where a page starts: after the row of this name and this id, which may be gone or renamed since. */
export interface Position {
  readonly name: string;
  readonly id: string;
}

/** Which rows of a list are wanted, and how many: all of them by default. */
export interface ListQuery {
  /** The exact name. */
  readonly name?: string | undefined;
  /** Those of one partner (endpoints and flows). */
  readonly partnerId?: string | undefined;
  /** The flows that use an endpoint: they take files from it, or send files or CONTRLs to it. */
  readonly endpointId?: string | undefined;
  readonly after?: Position | undefined;
  readonly limit?: number | undefined;
}

const Id = z.string().min(1).max(64).optional();
export const NamedQuery = z.strictObject({
  name: z.string().min(1).max(200).optional(),
  limit: z
    .string()
    .regex(/^(?:[1-9][0-9]?|100)$/)
    .optional(),
  cursor: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,2000}$/)
    .optional(),
});
export const EndpointsQuery = NamedQuery.extend({ partnerId: Id });
export const FlowsQuery = EndpointsQuery.extend({ endpointId: Id });

export const cursorOf = ({ name, id }: Position): string =>
  Buffer.from(JSON.stringify([id, name])).toString("base64url");

/** The position a cursor names. Only its bytes are the caller's: what they hold is checked here. */
export function positionOf(cursor: string): Position {
  const Cursor = z.tuple([z.string().regex(/^[1-9][0-9]{0,17}$/), z.string().min(1).max(200)]);
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    value = undefined;
  }
  const read = Cursor.safeParse(value);
  if (!read.success || read.data[1].includes("\u0000") || !read.data[1].isWellFormed()) {
    throw new ConfigurationError(400, "cursor: this is not the nextCursor of a page of this list.");
  }
  const [id, name] = read.data;
  return { id, name };
}

/** One page of a list as the api answers it; the whole list, without `nextCursor`, without `limit`. */
export async function pageOf<T extends Position, V>(
  query: z.output<typeof FlowsQuery>,
  read: (query: ListQuery) => Promise<T[]>,
  view: (row: T) => V,
): Promise<{ items: V[]; nextCursor?: string | null }> {
  const { limit: asked, cursor, ...filters } = query;
  const limit = asked === undefined ? undefined : Number(asked);
  const rows = await read({
    ...filters,
    after: cursor === undefined ? undefined : positionOf(cursor),
    // One more than the page, which says whether there is another.
    limit: limit === undefined ? undefined : limit + 1,
  });
  if (limit === undefined) return { items: rows.map(view) };
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    items: items.map(view),
    nextCursor: rows.length > limit && last !== undefined ? cursorOf(last) : null,
  };
}
