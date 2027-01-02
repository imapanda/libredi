import { X12ReadError, X12WriteError } from "../index.ts";

/** Text in the tests is UTF-8 unless it says otherwise. */
export const bytesOf = (text: string, encoding: "utf8" | "latin1" = "utf8"): Uint8Array =>
  new Uint8Array(Buffer.from(text, encoding));

export const textOf = (bytes: Uint8Array): string => Buffer.from(bytes).toString("utf8");

/** An ISA segment with the delimiters and the control number given, without its terminator. */
export function isa({
  element = "*",
  repetition = "^",
  component = ":",
  control = "000000001",
}: {
  readonly element?: string;
  readonly repetition?: string;
  readonly component?: string;
  readonly control?: string;
} = {}): string {
  return [
    "ISA",
    "Q0",
    " ".repeat(10),
    "Q0",
    " ".repeat(10),
    "QA",
    "SAMPLEBUYER    ",
    "QB",
    "SAMPLESELLER   ",
    "301015",
    "0830",
    repetition,
    "00000",
    control,
    "Q",
    "Q",
    component,
  ].join(element);
}

/** An interchange with the default delimiters: the segments between ISA and IEA are given. */
export const interchange = (body: readonly string[], groups = 1): string =>
  `${[isa(), ...body, `IEA*${groups}*000000001`].join("~")}~`;

export const GS = "GS*QQQ*BUYERAPP*SELLERAPP*20301015*0830*1*Q*Q00100";

/** What a call throws, which must be an error of this package. */
export function thrown<E extends X12ReadError | X12WriteError>(call: () => unknown): E {
  try {
    call();
  } catch (error) {
    if (error instanceof X12ReadError || error instanceof X12WriteError) {
      return error as E;
    }
    throw error;
  }
  throw new Error("nothing was thrown");
}
