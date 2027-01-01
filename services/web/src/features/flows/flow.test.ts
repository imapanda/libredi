import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { EXAMPLES } from "../first-run/examples.ts";
import { type Flow, type FlowDraft, flowDraft, flowFields, flowSettings, needsOf } from "./flow.ts";

const stamp = { createdAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-01T10:00:00.000Z" };
/** The flow `libredi flow import` stores of an example, as the guide does (#523). */
function imported(index: number): Flow {
  const example = EXAMPLES[index];
  if (example === undefined) throw new Error("no such example");
  return {
    id: "30",
    environment: "test",
    partnerId: "1",
    name: example.flowName,
    direction: example.direction,
    syntax: "edifact",
    messageType: example.messageType,
    messageVersion: example.messageVersion,
    associationCode: example.associationCode,
    sourceEndpointId: "2",
    destinationEndpointId: "3",
    validation: "strict",
    acknowledgement: "none",
    settings: example.settings as Flow["settings"],
    enabled: true,
    mappings: example.mappings.map((_, i) => ({ mappingId: String(i + 7), version: 1 })),
    ...stamp,
  };
}
const named = () => "erp-orders";
const settings = (draft: FlowDraft, before: Flow["settings"] = {}) => {
  const read = flowSettings(draft, before);
  return "settings" in read ? read.settings : read.problem;
};

describe("a flow and its form (#734)", () => {
  it.each([0, 1])(
    "gives back what an import stores when nothing is changed (example %i)",
    (index) => {
      const flow = imported(index);
      const before = {
        ...flow.settings,
        // What the form does not know stays: the agency of UNH, the expected parties...
        message: { agency: "UN" },
        parties: { test: [{ function: "BY", identifiers: ["9520000000011"] }] },
        fileNames: "as-configured",
      } as unknown as Flow["settings"];
      const draft = flowDraft({ ...flow, settings: before });
      expect(settings(draft, before)).toEqual(before);
      expect(flowFields(draft)).toEqual({
        name: flow.name,
        validation: flow.validation,
        acknowledgement: flow.acknowledgement,
        sourceEndpointId: "2",
        destinationEndpointId: "3",
        mappings: flow.mappings,
      });
      expect(needsOf(flow, named)).toEqual([]);
    },
  );

  it("keeps what the envelope has that the form does not show", () => {
    const envelope = {
      syntax: { identifier: "UNOC", version: 3 },
      sender: { id: "9520000000035", qualifier: "14", internalId: "EAST" },
      recipient: { id: "9520000000011" },
      applicationReference: "DESADV",
      test: true,
      lineBreak: "lf",
    };
    const before = { envelope } as unknown as Flow["settings"];
    const draft = flowDraft({ ...imported(1), settings: before });
    expect(draft.recipientQualifier).toBe("");
    expect(settings(draft, before)).toEqual(before);
    expect(settings({ ...draft, lineBreak: "", senderId: " 9520000000042 " }, before)).toEqual({
      envelope: {
        syntax: { identifier: "UNOC", version: 3 },
        sender: { id: "9520000000042", qualifier: "14", internalId: "EAST" },
        recipient: { id: "9520000000011" },
        applicationReference: "DESADV",
        test: true,
      },
    });
  });

  it("makes of the form what an import makes of the folder", () => {
    const folder = join(process.cwd(), "../../examples/flows/csv-to-desadv");
    const file = readFileSync(join(folder, "despatch.csv.yaml"), "utf8");
    const draft: FlowDraft = {
      ...flowDraft(undefined),
      direction: "outbound",
      format: file,
      senderId: "9520000000035",
      recipientId: "9520000000011",
      lineBreak: "lf",
    };
    expect(settings(draft)).toEqual({
      format: parse(file),
      envelope: EXAMPLES[1]?.settings["envelope"],
    });
  });

  it("sends the CONTRLs to an endpoint by its name, for an inbound flow that has them", () => {
    const draft = {
      ...flowDraft(undefined),
      acknowledgement: "contrl" as const,
      acknowledgementEndpoint: "partner-in",
    };
    expect(settings(draft)).toEqual({ acknowledgements: { endpoint: "partner-in" } });
    expect(settings({ ...draft, acknowledgement: "none" })).toEqual({});
    expect(settings({ ...draft, direction: "outbound" })).toEqual({});
  });

  it("refuses an ERP format that is no document, or of no format Libredi has", () => {
    const blank = flowDraft(undefined);
    expect(settings({ ...blank, format: "files: [" })).toBe("formatYaml");
    expect(settings({ ...blank, format: "just a text" })).toBe("formatYaml");
    expect(settings({ ...blank, format: "format: excel" })).toBe("formatKind");
    expect(settings({ ...blank, format: '{"format":"json"}' })).toEqual({
      format: { format: "json" },
    });
  });

  it("says what the worker would refuse a flow for, before a message fails", () => {
    const inbound = imported(0);
    const outbound = imported(1);
    const need = (flow: Flow, change: object, name: () => string | undefined = named) =>
      needsOf({ ...flow, ...change }, name);
    expect(need(inbound, { settings: {}, mappings: [], destinationEndpointId: null })).toEqual([
      "mapping",
      "format",
      "destination",
    ]);
    expect(need(inbound, { messageVersion: "96A" })).toEqual(["version"]);
    expect(need(inbound, { messageVersion: "D96A" })).toEqual([]);
    expect(need(inbound, { acknowledgement: "contrl" })).toEqual(["acknowledgements"]);
    expect(need(inbound, {}, () => "ERP orders")).toEqual(["destinationName"]);
    // Nothing is said of a name that is not known yet.
    expect(need(inbound, {}, () => undefined)).toEqual([]);
    expect(need(outbound, { settings: { format: { format: "xml" } } })).toEqual([
      "formatRead",
      "envelope",
    ]);
    // What only an inbound flow needs, and the reverse.
    expect(need(outbound, { acknowledgement: "contrl" })).toEqual([]);
  });

  it("agrees with the worker on each of these flows: refused when something is said, run when not", async () => {
    // The worker's own check, by its path: the console does not depend on a service.
    const worker = (await import(join(process.cwd(), "../worker/src/runtime/flows.ts"))) as {
      flowOfRecord: (record: unknown, registries: readonly unknown[]) => unknown;
    };
    const runs = (flow: Flow, destinationEndpoint: string | null) => {
      const record = {
        ...flow,
        isProduction: false,
        destinationEndpoint,
        mappings: flow.mappings.map(({ version }) => ({ version, name: "m", document: {} })),
      };
      try {
        worker.flowOfRecord(record, []);
        return true;
      } catch {
        return false;
      }
    };
    const format = (index: number) => imported(index).settings["format"];
    const cases: [number, object, string | null][] = [
      [0, {}, "erp-orders"],
      [1, {}, "partner-in"],
      [0, { settings: {} }, "erp-orders"],
      [0, { mappings: [] }, "erp-orders"],
      [0, { messageVersion: "96A" }, "erp-orders"],
      [0, { messageVersion: "D96A" }, "erp-orders"],
      [0, { destinationEndpointId: null }, null],
      [0, {}, "ERP orders"],
      [0, { acknowledgement: "contrl" }, "erp-orders"],
      [
        0,
        {
          acknowledgement: "contrl",
          settings: { format: format(0), acknowledgements: { endpoint: "partner-in" } },
        },
        "erp-orders",
      ],
      [1, { settings: { format: format(1) } }, "partner-in"],
      [1, { acknowledgement: "contrl" }, "partner-in"],
      [
        0,
        {
          acknowledgement: "contrl",
          settings: { format: format(0), acknowledgements: { endpoint: "Partner in" } },
        },
        "erp-orders",
      ],
      [0, { settings: { format: format(0), parties: "the buyer" } }, "erp-orders"],
      ...[
        { syntax: {} },
        { syntax: { identifier: "UNOC", version: "3" } },
        { lineBreak: "cr" },
        { lineBreak: "none" },
        { recipient: {} },
      ].map((change): [number, object, string] => [
        1,
        {
          settings: {
            format: format(1),
            envelope: { ...(imported(1).settings["envelope"] as object), ...change },
          },
        },
        "partner-in",
      ]),
    ];
    for (const [index, change, endpoint] of cases) {
      const flow = { ...imported(index), ...change };
      const needs = needsOf(flow, () => endpoint ?? undefined);
      expect(runs(flow, endpoint), JSON.stringify([change, endpoint, needs]).slice(0, 200)).toBe(
        needs.length === 0,
      );
    }
  });
});
