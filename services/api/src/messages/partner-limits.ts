import { defaultRegistry, type Registry } from "@libredi/service-kit";

/**
 * What one partner may send (#398): the size of a file, files per minute, and files and bytes per
 * day. Container limits protect the host, not the other partners: these keep one partner from
 * filling the archive or the queues. Every way a partner's file comes in (its SFTP account, a
 * server or mailbox polled for it, `POST /messages`) ends at the intake, which applies them.
 */
export interface PartnerLimits {
  /** Largest file, in bytes; an endpoint may set a smaller or larger one (`maxFileBytes`). */
  readonly maxFileBytes: number;
  /** Files of one partner in a minute, duplicates included. */
  readonly filesPerMinute: number;
  /** Files of one partner in a day (UTC), duplicates included. */
  readonly filesPerDay: number;
  /** Bytes of one partner archived in a day (UTC): the same file again archives none. */
  readonly bytesPerDay: number;
}

export const DEFAULT_PARTNER_LIMITS: PartnerLimits = {
  maxFileBytes: 50 * 1024 * 1024,
  filesPerMinute: 120,
  filesPerDay: 20_000,
  bytesPerDay: 10 * 1024 * 1024 * 1024,
};

/** The variables of the environment that override a limit, and the limit each one sets. */
export const PARTNER_LIMIT_VARIABLES = {
  LIBREDI_PARTNER_MAX_FILE_BYTES: "maxFileBytes",
  LIBREDI_PARTNER_FILES_PER_MINUTE: "filesPerMinute",
  LIBREDI_PARTNER_FILES_PER_DAY: "filesPerDay",
  LIBREDI_PARTNER_BYTES_PER_DAY: "bytesPerDay",
} as const satisfies Record<string, keyof PartnerLimits>;

/**
 * The limits, with the defaults replaced by the variables that are set. Empty keeps the default;
 * anything but a whole number above zero stops the api at start-up.
 */
export function partnerLimitsFromEnv(env: NodeJS.ProcessEnv): PartnerLimits {
  const limits: Record<keyof PartnerLimits, number> = { ...DEFAULT_PARTNER_LIMITS };
  for (const [name, field] of Object.entries(PARTNER_LIMIT_VARIABLES)) {
    const value = env[name];
    if (value === undefined || value === "") continue;
    const parsed = /^[1-9][0-9]*$/.test(value) ? Number(value) : Number.NaN;
    if (!Number.isSafeInteger(parsed)) {
      throw new Error(`${name} must be a whole number greater than zero, got "${value}"`);
    }
    limits[field] = parsed;
  }
  return limits;
}

/** The largest file an endpoint takes, from its settings, when it sets one. */
export function endpointMaxFileBytes(
  settings: Readonly<Record<string, unknown>>,
): number | undefined {
  const value = settings["maxFileBytes"];
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export const PARTNER_LIMIT_CODES = [
  "FILE_TOO_LARGE",
  "PARTNER_RATE_REACHED",
  "PARTNER_DAILY_FILES_REACHED",
  "PARTNER_DAILY_BYTES_REACHED",
] as const;
export type PartnerLimitCode = (typeof PARTNER_LIMIT_CODES)[number];

/**
 * Every refusal of a file by what its partner may send, by environment and reason (#398): what an
 * alert reads, since the log and the audit log note the first of a minute only. Each series is
 * there from the start, at 0, so that the first refusal is an increase. A file that the connectors
 * try again counts again. Never the partner: the audit log names it (`message.refused`).
 */
export function refusalCounter(
  environments: readonly string[],
  registry: Registry = defaultRegistry,
): (environment: string, code: PartnerLimitCode) => void {
  const refused = registry.counter(
    "libredi_partner_files_refused_total",
    "Files the intake refused because of what their partner may send (size, rate, daily quotas), by environment and reason; a file tried again counts again.",
    ["environment", "code"],
  );
  for (const environment of environments) {
    for (const code of PARTNER_LIMIT_CODES) refused.inc({ environment, code }, 0);
  }
  return (environment, code) => refused.inc({ environment, code });
}

/**
 * A file refused because of what its partner may send. Too large: 413, it will never pass. A rate
 * or a quota: 429 with the seconds until it frees, after which the sender tries again (the
 * connectors do, and keep the file meanwhile).
 */
export class PartnerLimitReached extends Error {
  override readonly name = "PartnerLimitReached";
  readonly statusCode: 413 | 429;
  readonly code: PartnerLimitCode;
  readonly partnerId: string;
  readonly endpointId: string | undefined;
  /** For a rate or a quota: when to try again. */
  readonly retryAfterSeconds: number | undefined;

  constructor(
    code: PartnerLimitCode,
    message: string,
    partnerId: string,
    endpointId: string | undefined,
    retryAfterSeconds?: number,
  ) {
    super(message);
    this.code = code;
    this.partnerId = partnerId;
    this.endpointId = endpointId;
    this.retryAfterSeconds = retryAfterSeconds;
    this.statusCode = code === "FILE_TOO_LARGE" ? 413 : 429;
  }
}

/**
 * Files of one partner wait for each other to be recorded (#480): one that waited too long is
 * answered 503, and its sender tries again a moment later, as for any busy service.
 */
export class PartnerBusy extends Error {
  override readonly name = "PartnerBusy";
  readonly statusCode = 503;
  readonly retryAfterSeconds = 1;
}

/**
 * What a partner sent: files (duplicates included) and bytes archived since the start of the day,
 * and files since a recent moment (the last minute), read together.
 */
export interface PartnerUsage {
  readonly files: number;
  readonly bytes: number;
  readonly recentFiles: number;
}

const startOfDay = (now: Date) =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

/** The refusal of a file larger than its partner, or its endpoint, may send. */
export function fileTooLarge(
  /** Undefined for a file refused as it came, past what it may have. */
  size: number | undefined,
  most: number,
  file: { readonly partnerId: string; readonly endpointId?: string | undefined },
): PartnerLimitReached {
  return new PartnerLimitReached(
    "FILE_TOO_LARGE",
    `The file has ${size === undefined ? `more than ${most}` : size} bytes; ${file.endpointId === undefined ? "a partner's file" : "a file of this endpoint"} may have ${most} at most.`,
    file.partnerId,
    file.endpointId,
  );
}

/**
 * Throws PartnerLimitReached when a file of `size` bytes from `partnerId` would go over a limit.
 * The counts are read, then the file recorded: files that arrive at the same moment may all pass the
 * last place, so a limit can be passed by as many files as are received at once.
 */
export async function checkPartnerLimits(input: {
  readonly limits: PartnerLimits;
  readonly partnerId: string;
  readonly endpointId: string | undefined;
  readonly endpointMaxFileBytes: number | undefined;
  readonly size: number;
  readonly now: Date;
  /** What the partner sent since `day`, and since `recent`. */
  readonly usage: (day: Date, recent: Date) => Promise<PartnerUsage>;
}): Promise<void> {
  const { limits, partnerId, endpointId, size, now } = input;
  const maxFileBytes = input.endpointMaxFileBytes ?? limits.maxFileBytes;
  if (size > maxFileBytes) throw fileTooLarge(size, maxFileBytes, { partnerId, endpointId });
  const midnight = startOfDay(now);
  const day = await input.usage(midnight, new Date(now.getTime() - 60_000));
  if (day.recentFiles >= limits.filesPerMinute) {
    throw new PartnerLimitReached(
      "PARTNER_RATE_REACHED",
      `The partner sent ${limits.filesPerMinute} files in the last minute, as many as it may. Retry in a minute.`,
      partnerId,
      endpointId,
      60,
    );
  }
  const untilTomorrow = Math.max(
    1,
    Math.ceil((midnight.getTime() + 86_400_000 - now.getTime()) / 1000),
  );
  if (day.files >= limits.filesPerDay) {
    throw new PartnerLimitReached(
      "PARTNER_DAILY_FILES_REACHED",
      `The partner sent ${limits.filesPerDay} files today (UTC), as many as it may in a day.`,
      partnerId,
      endpointId,
      untilTomorrow,
    );
  }
  if (day.bytes + size > limits.bytesPerDay) {
    throw new PartnerLimitReached(
      "PARTNER_DAILY_BYTES_REACHED",
      `The partner sent ${day.bytes} bytes today (UTC); with this file it would go over the ${limits.bytesPerDay} it may send in a day.`,
      partnerId,
      endpointId,
      untilTomorrow,
    );
  }
}
