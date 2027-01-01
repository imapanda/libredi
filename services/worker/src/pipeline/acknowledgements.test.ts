import { readContrl } from "@libredi/edifact";
import { describe, expect, it } from "vitest";
import { refusal } from "./acknowledgements.ts";

/* What the operator reads of a partner's CONTRL that rejects something. */

const reasonOf = (...says: string[]): string => {
  const body = ["UCI+IC1+US:14+THEM:14+7", ...says].map((segment) => `${segment}'`).join("");
  const text = `UNB+UNOA:3+THEM:14+US:14+301015:0900+C1'UNH+1+CONTRL:D:3:UN'${body}UNT+${says.length + 3}+1'UNZ+1+C1'`;
  const [acknowledgement] = readContrl(new TextEncoder().encode(text)).acknowledgements;
  return refusal(acknowledgement as NonNullable<typeof acknowledgement>);
};

const group = (reference: string, action: string) => `UCF+${reference}+A+B+${action}`;
const message = (reference: string, action: string) => `UCM+${reference}+ORDERS:D:96A:UN+${action}`;

describe("why a partner refused an interchange", () => {
  it("names the group that is rejected, whose messages the CONTRL does not name", () => {
    expect(reasonOf(group("G1", "4+29+UNE+2"), group("G2", "7"), message("1", "7"))).toBe(
      "The partner rejected 1 group of interchange IC1. Group G1: the control count does not match what was received (code 29) in UNE, element 1.",
    );
  });

  it("names groups and messages when both are", () => {
    expect(
      reasonOf(
        group("G1", "4+13+UNG"),
        group("G2", "7"),
        message("1", "4+28+UNT"),
        group("G3", "4"),
      ),
    ).toBe(
      "The partner rejected 2 groups and 1 message of interchange IC1. Group G1: a mandatory segment or data element is missing (code 13) in UNG; group G3: no reason given; message 1: the control references do not match (code 28) in UNT.",
    );
  });

  it("names the messages alone when there is no group", () => {
    expect(reasonOf(message("1", "4+29+UNT"), message("2", "7"))).toBe(
      "The partner rejected 1 message of interchange IC1. Message 1: the control count does not match what was received (code 29) in UNT.",
    );
  });
});
