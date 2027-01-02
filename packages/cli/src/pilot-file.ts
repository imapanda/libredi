import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { COMPARE_RULES } from "@libredi/erp-formats";
import { parse, YAMLParseError } from "yaml";
import { parseTarget, TargetError } from "./edifact-compare.ts";
import { isRule, RULE_NAMES, RULES } from "./edifact-rules.ts";
import { isDay, WEEKDAYS } from "./pilot-days.ts";
import { reason } from "./plain.ts";

/*
 * The pilot file: the flows of the shadow pilot, the folders of both sides and the rules of the
 * comparison, each with its reason (docs/pilot-exit-criteria.md). It is checked whole when it is
 * read, so that a mistake shows at once and not as a clean day.
 */

export class PilotError extends Error {}

/** A rule of a flow: what it is, the option of the comparison that applies it, and why. */
export interface PilotRule {
  readonly rule: string;
  readonly option: string;
  readonly reason: string;
}

export interface PilotFlow {
  readonly name: string;
  /** The partner whose messages they are: a name of `criteria.partners`. */
  readonly partner?: string;
  /** ERP files, in the format of a flow file, or EDIFACT messages of these types. */
  readonly files: { readonly flow: string } | { readonly edifact: readonly string[] };
  readonly ours: string;
  readonly theirs: string;
  readonly pairBy?: string;
  readonly rules: readonly PilotRule[];
  /** EDIFACT: the types of messages of its folders that the pilot does not compare, and why. */
  readonly notCompared: readonly { readonly type: string; readonly reason: string }[];
  /** Why a working day with nothing of this flow to compare is no surprise. */
  readonly mayBeEmpty?: string;
  /** The days with nothing to compare that a person looked at, each with what they found. */
  readonly quiet: readonly { readonly date: string; readonly reason: string }[];
}

/** What the exit criteria are computed with, besides the figures that were decided. */
export interface Criteria {
  /** The first day of the pilot. */
  readonly start: string;
  readonly busiestWeekday: string;
  /** The types of messages in scope. */
  readonly types: readonly string[];
  readonly partners: readonly {
    readonly name: string;
    /** The types it exchanges: at least one message of each must have been compared. */
    readonly exchanges: readonly string[];
    /** Why no acknowledgement of this partner is compared. */
    readonly noAcknowledgements?: string;
    /** The folder that the copies of its files come into; without one, why it sends nothing. */
    readonly inbound?: string;
    readonly sendsNothing?: string;
  }[];
  /** The one person who may agree with their own explanation, when they work alone. */
  readonly alone?: string;
}

export interface Pilot {
  /** The log of differences, and what the exit criteria are computed with: for the report. */
  readonly log?: string;
  readonly criteria?: Criteria;
  readonly reports: string;
  readonly timeZone: string;
  readonly flows: readonly PilotFlow[];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown, where: string): string => {
  if (value === undefined) throw new PilotError(`${where} is missing`);
  if (typeof value !== "string" || value.trim() === "") {
    throw new PilotError(`${where} is a text that is not empty`);
  }
  return value;
};

/** The entries of a list, each a mapping of these keys only, with its reason. */
function reasoned(
  value: unknown,
  where: string,
  keys: readonly string[],
): { entry: Record<string, unknown>; where: string; reason: string }[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new PilotError(`${where} is a list`);
  return value.map((entry, i) => {
    const at = `${where}[${i}]`;
    if (!isObject(entry)) throw new PilotError(`${at} is { ${keys.join(", ")}, reason }`);
    known(entry, [...keys, "reason"], at);
    return {
      entry,
      where: at,
      // A rule without one fails criterion 5.
      reason: text(
        entry["reason"],
        `${at}.reason (a rule of the pilot is written with its reason)`,
      ),
    };
  });
}

/** Refuses a key that is not one of these: a rule misspelt would otherwise be no rule. */
function known(entry: Record<string, unknown>, keys: readonly string[], where: string): void {
  const unknown = Object.keys(entry).find((key) => !keys.includes(key));
  if (unknown !== undefined) {
    throw new PilotError(`${where} has no ${unknown}: its keys are ${keys.join(", ")}`);
  }
}

/** Names a flow may not take: the files of the day's summary are named so. */
const RESERVED = new Set(["summary"]);

const FLOW_KEYS =
  "name partner flow edifact ours theirs pairBy sort ignore rules notCompared mayBeEmpty quiet".split(
    " ",
  );

/** The place of an EDIFACT value, as `compare-edifact` takes it. */
function place(value: unknown, where: string): string {
  const written = text(value, where);
  try {
    parseTarget(written);
  } catch (error) {
    if (!(error instanceof TargetError)) throw error;
    throw new PilotError(`${where}: ${error.message}`);
  }
  return written;
}

/** The rules of a comparison turned on or off, each with its reason. */
function switches(
  value: unknown,
  where: string,
  names: readonly string[],
  isOn: (name: string) => boolean,
): PilotRule[] {
  return reasoned(value, where, ["rule", "on"]).map(({ entry, where, reason }) => {
    const name = text(entry["rule"], `${where}.rule`);
    if (!names.includes(name)) {
      throw new PilotError(`${where}.rule is one of ${names.join(", ")}`);
    }
    const on = entry["on"] ?? true;
    if (typeof on !== "boolean") throw new PilotError(`${where}.on is true or false`);
    if (on === isOn(name)) {
      throw new PilotError(`${where}: the rule ${name} is ${on ? "on" : "off"} as it is`);
    }
    return {
      rule: `${name} ${on ? "on" : "off"}`,
      option: `--${on ? "" : "no-"}rule=${name}`,
      reason,
    };
  });
}

function edifactRules(flow: Record<string, unknown>, where: string): PilotRule[] {
  if (flow["sort"] !== undefined) {
    throw new PilotError(`${where}.sort is for ERP files: EDIFACT has the rule qualified-order`);
  }
  const isOn = (name: string) => isRule(name) && RULES[name].on;
  return [
    ...switches(flow["rules"], `${where}.rules`, RULE_NAMES, isOn),
    ...reasoned(flow["ignore"], `${where}.ignore`, ["place"]).map(({ entry, where, reason }) => {
      const ignored = place(entry["place"], `${where}.place`);
      return { rule: `ignore ${ignored}`, option: `--ignore=${ignored}`, reason };
    }),
  ];
}

function erpRules(flow: Record<string, unknown>, where: string): PilotRule[] {
  return [
    ...switches(flow["rules"], `${where}.rules`, Object.keys(COMPARE_RULES), () => true),
    ...reasoned(flow["sort"], `${where}.sort`, ["records"]).map(({ entry, where, reason }) => {
      const records = text(entry["records"], `${where}.records`);
      return { rule: `sort ${records}`, option: `--sort=${records}`, reason };
    }),
    ...reasoned(flow["ignore"], `${where}.ignore`, ["column"]).map(({ entry, where, reason }) => {
      const column = text(entry["column"], `${where}.column`);
      return { rule: `ignore ${column}`, option: `--ignore=${column}`, reason };
    }),
  ];
}

const isType = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Z]{6}$/.test(value);

const types = (value: unknown, where: string): string[] => {
  if (!Array.isArray(value) || value.length === 0 || !value.every(isType)) {
    throw new PilotError(`${where} is a list of message types, such as [INVOIC]`);
  }
  return value;
};

/** Names, of a folder or of a partner: nothing that a report or a path has to escape. */
const named = (value: unknown, where: string) => {
  const name = text(value, where);
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) {
    throw new PilotError(`${where} is lowercase letters, digits and dashes`);
  }
  return name;
};

function criteriaOf(value: unknown, folder: string): Criteria {
  const where = "criteria";
  if (!isObject(value)) throw new PilotError(`${where} is a mapping`);
  known(value, ["start", "busiestWeekday", "types", "partners", "alone"], where);
  const start = text(value["start"], `${where}.start`);
  if (!isDay(start)) throw new PilotError(`${where}.start is a day such as 2030-10-01`);
  const busiestWeekday = text(value["busiestWeekday"], `${where}.busiestWeekday`);
  if (!WEEKDAYS.includes(busiestWeekday)) {
    throw new PilotError(`${where}.busiestWeekday is a day such as monday`);
  }
  const { partners } = value;
  if (!Array.isArray(partners) || partners.length === 0) {
    throw new PilotError(`${where}.partners is a list of at least one partner`);
  }
  const names: string[] = [];
  const copies: (string | undefined)[] = [];
  return {
    start,
    busiestWeekday,
    types: types(value["types"], `${where}.types`),
    partners: partners.map((partner, i) => {
      const at = `${where}.partners[${i}]`;
      if (!isObject(partner)) throw new PilotError(`${at} is { name, exchanges }`);
      known(partner, ["name", "exchanges", "noAcknowledgements", "inbound", "sendsNothing"], at);
      const name = named(partner["name"], `${at}.name`);
      const taken = names.indexOf(name);
      if (taken >= 0) throw new PilotError(`${at}.name is taken by ${where}.partners[${taken}]`);
      names.push(name);
      const without = partner["noAcknowledgements"];
      const { inbound, sendsNothing } = partner;
      if ((inbound === undefined) === (sendsNothing === undefined)) {
        throw new PilotError(
          `${at} has inbound (the folder that the copies of its files come into) or sendsNothing (why there is none), one of them`,
        );
      }
      const copiesIn =
        inbound === undefined ? undefined : resolve(folder, text(inbound, `${at}.inbound`));
      // A line that was copied and not changed: the folder of the other partner would be forgotten.
      const same = copiesIn === undefined ? -1 : copies.indexOf(copiesIn);
      if (same >= 0) {
        throw new PilotError(`${at}.inbound is the folder of ${where}.partners[${same}]`);
      }
      copies.push(copiesIn);
      return {
        name,
        exchanges: types(partner["exchanges"], `${at}.exchanges`),
        ...(without === undefined
          ? {}
          : { noAcknowledgements: text(without, `${at}.noAcknowledgements`) }),
        ...(inbound === undefined
          ? { sendsNothing: text(sendsNothing, `${at}.sendsNothing`) }
          : { inbound: copiesIn as string }),
      };
    }),
    ...(value["alone"] === undefined ? {} : { alone: text(value["alone"], `${where}.alone`) }),
  };
}

/**
 * Refuses a folder of the pilot in a Git checkout: what it holds is real, and one `git add` away
 * from being public (docs/pilot.md, "Rules for real data").
 */
async function outsideGit(path: string, where: string): Promise<void> {
  /** Whether it is there; an error that does not say stops the command, rather than pass. */
  const exists = async (at: string) =>
    stat(at).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
        throw new PilotError(
          `${where}: cannot tell whether it is in a Git checkout (${error.code})`,
        );
      },
    );
  // Where the folder really is, links followed: from the nearest one that exists.
  let folder = path;
  while (!(await exists(folder)) && dirname(folder) !== folder) folder = dirname(folder);
  for (folder = await realpath(folder); ; folder = dirname(folder)) {
    // A file in a linked worktree, a folder in any other checkout.
    if (await exists(join(folder, ".git"))) {
      throw new PilotError(
        `${where} is in a Git checkout (${folder}): the files of a pilot are real, and stay out of any`,
      );
    }
    if (dirname(folder) === folder) return;
  }
}

/** The types an EDIFACT flow leaves out: never one that it compares. */
function notCompared(value: unknown, where: string, compared: readonly string[]) {
  return reasoned(value, where, ["type"]).map(({ entry, where, reason }) => {
    const { type } = entry;
    if (!isType(type)) throw new PilotError(`${where}.type is a message type, such as APERAK`);
    if (compared.includes(type)) throw new PilotError(`${where}.type ${type} is compared`);
    return { type, reason };
  });
}

const quietDays = (value: unknown, where: string) =>
  reasoned(value, where, ["date"]).map(({ entry, where, reason }) => {
    const date = text(entry["date"], `${where}.date`);
    if (!isDay(date)) throw new PilotError(`${where}.date is a day such as 2030-10-15`);
    return { date, reason };
  });

/**
 * Why a YAML file cannot be read, without the line that the parser quotes: the pilot file names the
 * partners, the log of differences explains them, and an error ends up in the log of cron.
 */
export function yamlReason(error: unknown): string {
  if (!(error instanceof YAMLParseError)) return reason(error);
  const line = error.linePos?.[0].line;
  return `it is not valid YAML${line === undefined ? "" : `, line ${line}`} (${error.code})`;
}

/** Refuses two flows that read the same messages: each would be compared, and counted, twice. */
function apart(flows: readonly PilotFlow[]): void {
  for (const [i, flow] of flows.entries()) {
    for (const [j, other] of flows.slice(0, i).entries()) {
      for (const side of ["ours", "theirs"] as const) {
        if (flow[side] !== other[side]) continue;
        const types = "edifact" in flow.files ? flow.files.edifact : [];
        const same = "edifact" in other.files ? other.files.edifact : [];
        const shared = types.filter((type) => same.includes(type));
        // ERP files have no type to tell them apart.
        if (types.length > 0 && same.length > 0 && shared.length === 0) continue;
        throw new PilotError(
          `flows[${j}] and flows[${i}] read the same folder ${side}${shared.length === 0 ? "" : ` for ${shared.join(", ")}`}: each message belongs to one flow`,
        );
      }
    }
  }
}

/**
 * Reads and checks a pilot file; its paths become absolute. An error names a place of the file, and
 * not the name of a partner or of a flow that it holds there.
 */
export async function readPilot(path: string): Promise<Pilot> {
  let document: unknown;
  try {
    document = parse(await readFile(path, "utf8"));
  } catch (error) {
    throw new PilotError(`cannot read the pilot file: ${yamlReason(error)}`);
  }
  if (!isObject(document)) throw new PilotError("the pilot file is not a YAML mapping");
  known(document, ["reports", "timeZone", "log", "criteria", "quiet", "flows"], "the pilot file");
  const folder = dirname(path);
  const criteria =
    document["criteria"] === undefined ? undefined : criteriaOf(document["criteria"], folder);
  const timeZone =
    document["timeZone"] === undefined ? "UTC" : text(document["timeZone"], "timeZone");
  try {
    new Intl.DateTimeFormat("en", { timeZone });
  } catch {
    throw new PilotError(`timeZone ${timeZone} is not a time zone such as Europe/Paris`);
  }
  const flows = document["flows"];
  if (!Array.isArray(flows) || flows.length === 0) {
    throw new PilotError("flows is a list of at least one flow");
  }
  const holidays = quietDays(document["quiet"], "quiet");
  const names: string[] = [];
  const reports = resolve(folder, text(document["reports"], "reports"));
  /** A folder to read from, never inside the reports, which each run replaces. */
  const source = (value: unknown, where: string) => {
    const path = resolve(folder, text(value, where));
    if (path === reports || path.startsWith(`${reports}${sep}`)) {
      throw new PilotError(`${where} is inside the reports folder, which each run replaces`);
    }
    return path;
  };
  const pilot: Pilot = {
    reports,
    timeZone,
    ...(document["log"] === undefined
      ? {}
      : { log: resolve(folder, text(document["log"], "log")) }),
    ...(criteria === undefined ? {} : { criteria }),
    flows: flows.map((flow, i) => {
      const where = `flows[${i}]`;
      if (!isObject(flow)) throw new PilotError(`${where} is not a mapping`);
      known(flow, FLOW_KEYS, where);
      const name = named(flow["name"], `${where}.name`);
      if (RESERVED.has(name)) {
        throw new PilotError(`${where}.name ${name} is the name of the summary of each day`);
      }
      const taken = names.indexOf(name);
      if (taken >= 0) throw new PilotError(`${where}.name is taken by flows[${taken}]`);
      names.push(name);
      const ours = source(flow["ours"], `${where}.ours`);
      const theirs = source(flow["theirs"], `${where}.theirs`);
      if (ours === theirs) throw new PilotError(`${where}.ours and .theirs are the same folder`);
      const edifact =
        flow["edifact"] === undefined ? undefined : types(flow["edifact"], `${where}.edifact`);
      if ((edifact === undefined) === (flow["flow"] === undefined)) {
        throw new PilotError(
          `${where} has a flow (ERP files) or edifact (the types of EDIFACT messages), one of them`,
        );
      }
      const partner = flow["partner"];
      if (criteria !== undefined || partner !== undefined) {
        const name = named(partner, `${where}.partner`);
        if (criteria !== undefined && !criteria.partners.some((other) => other.name === name)) {
          throw new PilotError(`${where}.partner is not one of criteria.partners`);
        }
      }
      if (edifact === undefined && flow["notCompared"] !== undefined) {
        throw new PilotError(`${where}.notCompared is for EDIFACT messages`);
      }
      const pairBy = flow["pairBy"];
      return {
        name,
        ...(partner === undefined ? {} : { partner: partner as string }),
        files:
          edifact === undefined
            ? { flow: resolve(folder, text(flow["flow"], `${where}.flow`)) }
            : { edifact },
        ours,
        theirs,
        ...(pairBy === undefined
          ? {}
          : {
              pairBy:
                edifact === undefined
                  ? text(pairBy, `${where}.pairBy`)
                  : place(pairBy, `${where}.pairBy`),
            }),
        rules: edifact === undefined ? erpRules(flow, where) : edifactRules(flow, where),
        notCompared: notCompared(flow["notCompared"], `${where}.notCompared`, edifact ?? []),
        ...(flow["mayBeEmpty"] === undefined
          ? {}
          : { mayBeEmpty: text(flow["mayBeEmpty"], `${where}.mayBeEmpty`) }),
        quiet: [...quietDays(flow["quiet"], `${where}.quiet`), ...holidays],
      };
    }),
  };
  apart(pilot.flows);
  await outsideGit(folder, "the pilot file");
  await outsideGit(reports, "reports");
  for (const [i, { ours, theirs }] of pilot.flows.entries()) {
    await outsideGit(ours, `flows[${i}].ours`);
    await outsideGit(theirs, `flows[${i}].theirs`);
  }
  for (const [i, { inbound }] of (criteria?.partners ?? []).entries()) {
    if (inbound !== undefined) await outsideGit(inbound, `criteria.partners[${i}].inbound`);
  }
  if (pilot.log !== undefined) await outsideGit(pilot.log, "log");
  return pilot;
}
