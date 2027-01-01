import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { UsageReport } from "../schemas.ts";
import type { ZodTypeProvider } from "../zod.ts";
import { addCounters, dayOf, type UsageMeter, ZERO } from "./meter.ts";

const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const Query = z.strictObject({ from: Day.optional(), to: Day.optional() });

/** Longest period of a report, in days. */
export const MAX_DAYS = 366;
const DAY_MS = 24 * 60 * 60 * 1000;

/** A period that is not one (HTTP 400). */
class InvalidPeriod extends Error {
  override readonly name = "InvalidPeriod";
  readonly statusCode = 400;
}

/** Administrators read the counters; the api adds to them as files come in. */
export function registerUsageRoutes(
  app: FastifyInstance,
  meter: UsageMeter,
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
      const from = request.query.from ?? dayOf(new Date(Date.parse(to) - 29 * DAY_MS));
      const span = (Date.parse(to) - Date.parse(from)) / DAY_MS + 1;
      if (Number.isNaN(span) || span < 1 || span > MAX_DAYS) {
        throw new InvalidPeriod(
          `from must be a day before to, at most ${MAX_DAYS} days apart (YYYY-MM-DD).`,
        );
      }
      // The rows of the environments of the caller's token only: test and production never share
      // data, counters included (#274, #149).
      const visible = request.token?.environments ?? [];
      const rows = (await meter.report(from, to)).filter((row) =>
        (visible as readonly string[]).includes(row.environment),
      );
      const totals = rows.reduce((sum, row) => addCounters(sum, row), ZERO);
      return { from, to, rows: rows.map((row) => ({ ...row })), totals: { ...totals } };
    },
  );
}
