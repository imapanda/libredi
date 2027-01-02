import type { SegmentData } from "./serialize.ts";

/** What ISA says about a party: the kind of its identifier, and the identifier. */
export interface Party {
  readonly qualifier: string;
  readonly id: string;
}

/**
 * What ISA says that is neither in the data nor about the parties. Most partners leave the two values blank,
 * and agree on the codes, which come from the standard: Libredi does not know them.
 */
export interface IsaAgreement {
  /** Elements 1 and 2 of ISA. */
  readonly authorization: { readonly qualifier: string; readonly value?: string };
  /** Elements 3 and 4 of ISA. */
  readonly password: { readonly qualifier: string; readonly value?: string };
  /** Element 14: whether the interchange itself is to be acknowledged. */
  readonly acknowledgementRequest: string;
}

export interface IsaSettings extends IsaAgreement {
  readonly sender: Party;
  readonly receiver: Party;
  readonly preparedAt: Date;
  /** Element 12. */
  readonly version: string;
  /** Element 13, filled with zeros to 9 digits. */
  readonly controlNumber: string;
  /** Element 15: test or production, in the code of the standard. */
  readonly usage: string;
  /** Element 11 when the delimiters have no repetition separator. Default: a space. */
  readonly instead?: string;
}

export interface GsSettings {
  readonly type: string;
  readonly sender: string;
  readonly receiver: string;
  readonly preparedAt: Date;
  readonly controlNumber: string;
  readonly agency: string;
  readonly version: string;
}

/** Throws a `RangeError` for a date that an envelope cannot say. */
export function checkDate(date: Date): void {
  if (
    Number.isNaN(date.getTime()) ||
    date.getUTCFullYear() < 1000 ||
    date.getUTCFullYear() > 9999
  ) {
    throw new RangeError(
      `the date of an envelope must be between the years 1000 and 9999, not ${date}`,
    );
  }
}

/** `CCYYMMDD` and `HHMM`, in UTC. */
function written(date: Date): { readonly day: string; readonly time: string } {
  checkDate(date);
  const text = date.toISOString();
  return { day: text.slice(0, 10).replaceAll("-", ""), time: text.slice(11, 16).replace(":", "") };
}

/** The ISA of an interchange. Its delimiters are written by the serializer. */
export function isaData(settings: IsaSettings): SegmentData {
  const { day, time } = written(settings.preparedAt);
  return {
    tag: "ISA",
    elements: [
      settings.authorization.qualifier,
      settings.authorization.value ?? "",
      settings.password.qualifier,
      settings.password.value ?? "",
      settings.sender.qualifier,
      settings.sender.id,
      settings.receiver.qualifier,
      settings.receiver.id,
      day.slice(2),
      time,
      settings.instead ?? "",
      settings.version,
      settings.controlNumber,
      settings.acknowledgementRequest,
      settings.usage,
      "",
    ],
  };
}

/** The IEA that closes it: its number is the one of ISA as it is written, zeros included. */
export const ieaData = (groups: number, controlNumber: string): SegmentData => ({
  tag: "IEA",
  elements: [String(groups), controlNumber.padStart(9, "0")],
});

export function gsData(settings: GsSettings): SegmentData {
  const { day, time } = written(settings.preparedAt);
  return {
    tag: "GS",
    elements: [
      settings.type,
      settings.sender,
      settings.receiver,
      day,
      time,
      settings.controlNumber,
      settings.agency,
      settings.version,
    ],
  };
}

/** A transaction set with its ST and SE, which counts its segments. */
export function setData(
  type: string,
  controlNumber: string,
  convention: string | undefined,
  body: readonly SegmentData[],
): SegmentData[] {
  const st = convention === undefined ? [type, controlNumber] : [type, controlNumber, convention];
  return [
    { tag: "ST", elements: st },
    ...body,
    { tag: "SE", elements: [String(body.length + 2), controlNumber] },
  ];
}

/** Without the empty ones at the end, which say nothing. */
export function trimmed<T extends string | readonly string[]>(values: readonly T[]): readonly T[] {
  let length = values.length;
  while (length > 0 && (values[length - 1] as T).length === 0) {
    length--;
  }
  return values.slice(0, length);
}
