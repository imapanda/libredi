import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { UsageReport } from "../schemas.ts";
import type { ZodTypeProvider } from "../zod.ts";
import { addCounters, DAY_MS, dayOf, dayStart, type UsageReader, ZERO } from "./meter.ts";

/** The first day a report takes: the calendar has no year 0. */
const FIRST_DAY = "0001-01-01";
/** A day of the calendar: `2026-02-31` is none (#582), where Date would read 3 March. */
const Day = z.iso.date().refine((day) => day >= FIRST_DAY, `A day is ${FIRST_DAY} or later.`);
const Query = z.strictObject({ from: Day.optional(), to: Day.optional() });

/** Longest period of a report, in days. */
export const MAX_DAYS = 366;

/** A period that is not one (HTTP 400). */
class InvalidPeriod extends Error {
  override readonly name = "InvalidPeriod";
  readonly statusCode = 400;
}

/** Administrators read the counters of the environments of their token. */
export function registerUsageRoutes(
  app: FastifyInstance,
  usage: UsageReader,
  now: () => Date = () => new Date(),
): void {
  app.withTypeProvider<ZodTypeProvider>().get(
    "/usage",
    {
      config: { access: "admin" },
      schema: { querystring: Query, response: { 200: UsageReport } },
    },
    async (request) => {
      const to = request.query.to ?? dayOf(now());
      const end = dayStart(to).getTime();
      const from =
        request.query.from ??
        dayOf(new Date(Math.max(end - 29 * DAY_MS, dayStart(FIRST_DAY).getTime())));
      const span = (end - dayStart(from).getTime()) / DAY_MS + 1;
      if (Number.isNaN(span) || span < 1 || span > MAX_DAYS) {
        throw new InvalidPeriod(
          `from must be a day before to, at most ${MAX_DAYS} days apart (YYYY-MM-DD).`,
        );
      }
      // The rows of the environments of the caller's token only: test and production never share
      // data, counters included (#274, #149).
      const rows = await usage.report(from, to, request.token?.environments ?? []);
      const totals = rows.reduce((sum, row) => addCounters(sum, row), ZERO);
      return { from, to, rows: rows.map((row) => ({ ...row })), totals: { ...totals } };
    },
  );
}
