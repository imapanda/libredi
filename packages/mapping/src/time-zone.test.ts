import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { compileMapping } from "./evaluate.ts";

const fixture = fileURLToPath(new URL("./fixtures/time-zone-run.ts", import.meta.url));

/** What the fixture prints when the machine is in this time zone. */
function inTimeZone(tz: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fixture], {
      env: { PATH: process.env["PATH"] ?? "", TZ: tz },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      err += chunk.toString();
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolve(JSON.parse(out) as Record<string, unknown>);
      else reject(new Error(`the fixture failed in ${tz} (${code}): ${err}`));
    });
  });
}

const run = (expression: string, input: unknown = {}) =>
  compileMapping({ fields: { a: { expression } } }).run(input);

describe("$toMillis", () => {
  // The expectations are numbers worked out by hand, in UTC.
  const expected = {
    noOffset: 1577836800000, // 2020-01-01T00:00:00Z
    fraction: 1592224245123,
    summer: 1593604800000,
    nonexistentInParis: 1585449000000, // 02:30 on the day the clocks of Paris went forward
    repeatedInParis: 1603593000000, // 02:30 on the day they went back: both 02:30s are one UTC time
    zulu: 1577836800000,
    offset: 1577829600000,
    dateOnly: 1577836800000,
    picture: 1577874600000,
    back: "2020-01-01T00:00:00.000Z",
  };

  it("gives the same output whatever the time zone of the machine (issue #232)", async () => {
    const zones = [
      "UTC",
      "Europe/Paris",
      "Asia/Tokyo",
      "America/New_York",
      "Asia/Kolkata",
      "Pacific/Auckland",
    ];
    const outputs = await Promise.all(zones.map(inTimeZone));
    for (const [index, output] of outputs.entries()) {
      expect(output, zones[index]).toEqual(expected);
    }
  });

  it("reads a timestamp that has a time and no offset as UTC", async () => {
    expect(await run('$toMillis("2020-01-01T00:00:00")')).toEqual({ a: 1577836800000 });
    expect(await run('$toMillis("2020-01-01T00:00:00.5")')).toEqual({ a: 1577836800500 });
    expect(await run('$toMillis("2020T01:02:03")')).toEqual({ a: 1577840523000 });
    expect(await run('$toMillis("2020-01T01:02:03")')).toEqual({ a: 1577840523000 });
  });

  it("leaves a timestamp that says its offset to the offset", async () => {
    expect(await run('$toMillis("2020-01-01T00:00:00Z")')).toEqual({ a: 1577836800000 });
    expect(await run('$toMillis("2020-01-01T00:00:00+02:00")')).toEqual({ a: 1577829600000 });
    expect(await run('$toMillis("2020-01-01T00:00:00-0530")')).toEqual({ a: 1577856600000 });
    expect(await run('$toMillis("2020-01-01T00:00:00.250+01:00")')).toEqual({ a: 1577833200250 });
  });

  it("keeps JSONata's way with a date alone, a picture, and a value that is not there", async () => {
    expect(await run('$toMillis("2020-01-01")')).toEqual({ a: 1577836800000 });
    expect(
      await run('$toMillis("2020-01-01 10:30 +0200", "[Y0001]-[M01]-[D01] [H01]:[m01] [Z0000]")'),
    ).toEqual({
      a: 1577867400000,
    });
    expect(await run("$toMillis(missing)")).toEqual({});
    // A picture is the way to read the timestamp, even one that has no offset and would read as ISO.
    expect(await run('$toMillis("2020-01-01T00:00:00", "[D01]/[M01]/[Y0001]")')).toEqual({});
    expect(await run('$toMillis("13/02/2020", "[D01]/[M01]/[Y0001]")')).toEqual({
      a: 1581552000000,
    });
    expect(
      await run('$toMillis("2020-01-01T00:00:00", "[Y0001]-[M01]-[D01]T[H01]:[m01]:[s01]")'),
    ).toEqual({
      a: 1577836800000,
    });
  });

  it("takes its argument from the context, like the function it replaces", async () => {
    expect(await run("ts ~> $toMillis()", { ts: "2020-01-01T00:00:00" })).toEqual({
      a: 1577836800000,
    });
    expect(
      await run("$map(items, function($v) { $toMillis($v) })", {
        items: ["2020-01-01T00:00:00", "2020-01-01T00:00:00Z"],
      }),
    ).toEqual({
      a: [1577836800000, 1577836800000],
    });
  });

  it("still refuses what is not a timestamp, with JSONata's code and the field and place of the call", async () => {
    await expect(run('1 + $toMillis("garbage")')).rejects.toMatchObject({
      name: "MappingError",
      code: "EXPRESSION_FAILED",
      field: "a",
      position: 14,
      message: expect.stringContaining('ISO 8601 formatted timestamp. Given "garbage"'),
    });
    await expect(run('$toMillis("2020-01-01T00:00:00 ")')).rejects.toMatchObject({
      field: "a",
      position: 10,
    });
    await expect(run('$toMillis("2020-13-45T99:99:99")')).rejects.toMatchObject({ field: "a" });
  });
});
