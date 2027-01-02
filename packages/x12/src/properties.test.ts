import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type InterchangeData,
  readInterchanges,
  readSegments,
  readTransactionSets,
  serialize,
  serializeData,
  validate,
} from "./index.ts";
import { dataOf, model, written } from "./testing/model.ts";

/*
 * Random interchanges whose envelope is right, with any delimiters, line breaks and values, against a
 * second writer that is plain string work (src/testing/model.ts).
 */

const asText = (bytes: Uint8Array): string => Buffer.from(bytes).toString("utf8");

describe("an interchange written from a model", () => {
  it("is written by the serializer as the plain writer writes it", () => {
    fc.assert(
      fc.property(model, (source) => {
        const data = dataOf(source);
        expect(asText(serializeData(data))).toBe(asText(written(data)));
      }),
    );
  });

  it("is read back as the same data, and written again as the same bytes", () => {
    fc.assert(
      fc.property(model, (source) => {
        const data = dataOf(source);
        const bytes = written(data);
        const read = readInterchanges(bytes);
        expect(read).toEqual([data]);
        expect(asText(serializeData(read[0] as InterchangeData))).toBe(asText(bytes));
      }),
    );
  });

  it("has nothing wrong, and the right counts", () => {
    fc.assert(
      fc.property(model, (source) => {
        const report = validate(written(dataOf(source)));
        // The model also makes empty groups and interchanges, and tags between ST and SE are its own.
        const wrong = report.issues.filter((issue) => !issue.code.startsWith("EMPTY_"));
        expect(wrong).toEqual([]);
        expect(report).toMatchObject({
          complete: true,
          interchangeCount: 1,
          groupCount: source.groups.length,
          transactionSetCount: source.groups.flat().length,
        });
        expect(report.issueCount).toBe(
          source.groups.length === 0 ? 1 : source.groups.filter((sets) => sets.length === 0).length,
        );
      }),
    );
  });

  it("gives its transaction sets, each with its bytes", () => {
    fc.assert(
      fc.property(model, (source) => {
        const data = dataOf(source);
        const bytes = written(data);
        const sets = [...readTransactionSets(bytes)];
        expect(sets.map((set) => set.segmentCount - 2)).toEqual(
          source.groups.flat().map((segments) => segments.length),
        );
        for (const set of sets) {
          expect(serialize(set)).toEqual(bytes.slice(set.start, set.end));
          expect(set.segments.map((s) => s.number)).toEqual(
            Array.from({ length: set.segmentCount }, (_none, i) => set.st.number + i),
          );
        }
      }),
    );
  });

  it("keeps its own delimiters next to others in one file", () => {
    fc.assert(
      fc.property(fc.array(model, { minLength: 2, maxLength: 3 }), (sources) => {
        const interchanges = sources.map((source, i) => dataOf(source, String(i).padStart(9, "0")));
        const bytes = Buffer.concat(interchanges.map(written));
        expect(readInterchanges(bytes)).toEqual(interchanges);
      }),
    );
  });
});

it("covers the file: segments follow each other, with only line breaks between them", () => {
  fc.assert(
    fc.property(model, (source) => {
      const bytes = written(dataOf(source));
      let end = 0;
      for (const segment of readSegments(bytes)) {
        expect(bytes.slice(end, segment.start).every((byte) => byte === 10 || byte === 13)).toBe(
          true,
        );
        const { element, terminator } = segment.interchange.delimiters;
        expect(bytes[segment.end - 1]).toBe(terminator);
        for (const view of segment.elements) {
          expect(bytes[view.start - 1]).toBe(element);
          expect([element, terminator]).toContain(bytes[view.end]);
        }
        end = segment.end;
      }
      expect(bytes.slice(end).every((byte) => byte === 10 || byte === 13)).toBe(true);
    }),
  );
});
