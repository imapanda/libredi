// Runs a mapping that reads timestamps, in the time zone of the environment (TZ): used by
// time-zone.test.ts, which runs it under several and compares what it prints.
import { compileMapping } from "../evaluate.ts";

const mapping = compileMapping({
  fields: {
    noOffset: { expression: '$toMillis("2020-01-01T00:00:00")' },
    fraction: { expression: '$toMillis("2020-06-15T12:30:45.123")' },
    summer: { expression: '$toMillis("2020-07-01T12:00:00")' },
    nonexistentInParis: { expression: '$toMillis("2020-03-29T02:30:00")' },
    repeatedInParis: { expression: '$toMillis("2020-10-25T02:30:00")' },
    zulu: { expression: '$toMillis("2020-01-01T00:00:00Z")' },
    offset: { expression: '$toMillis("2020-01-01T00:00:00+02:00")' },
    dateOnly: { expression: '$toMillis("2020-01-01")' },
    picture: { expression: '$toMillis("2020-01-01 10:30", "[Y0001]-[M01]-[D01] [H01]:[m01]")' },
    back: { expression: '$fromMillis($toMillis("2020-01-01T00:00:00"))' },
  },
});
process.stdout.write(JSON.stringify(await mapping.run({})));
