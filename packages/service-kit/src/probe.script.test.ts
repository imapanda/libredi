import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

/*
 * scripts/probe.sh with a stand-in for curl, which answers the intake and the states of the
 * message from STUB_* variables: what it sends, what it says, its exit status and its figures for
 * node_exporter. The real chain is probed by scripts/e2e-compose.sh.
 */

const root = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");
const script = join(root, "scripts/probe.sh");
const folder = mkdtempSync(join(tmpdir(), "libredi-probe-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const bin = join(folder, "bin");
mkdirSync(bin);
const metrics = join(folder, "metrics");
mkdirSync(metrics);
const ID = "0190f4a0-0000-7000-8000-000000000001";
const TOKEN = "libredi_0123456789abcdef_secret";

// Records its arguments, its file of options and the file it sends; answers from STUB_INTAKE and
// the states, one per call, of STUB_STATES.
writeFileSync(
  join(bin, "curl"),
  `#!/bin/sh
echo "$*" >>"$CALLS"
out=""
data=""
last=""
for argument in "$@"; do last=$argument; done
while [ $# -gt 0 ]; do
  case "$1" in
    --output) out=$2; shift 2 ;;
    --config) cat "$2" >>"$CONFIGS"; shift 2 ;;
    --data-binary) data=$2; shift 2 ;;
    *) shift ;;
  esac
done
if [ -n "$data" ]; then
  cp "\${data#@}" "$SENT"
  printf '%s' "\${STUB_INTAKE_BODY:-{\\"id\\":\\"${ID}\\",\\"environment\\":\\"test\\",\\"state\\":\\"received\\"}}" >"$out"
  printf '%s' "\${STUB_INTAKE:-201}"
  exit 0
fi
case "$last" in
  */alerts\\?limit=500) printf '%s' "\${STUB_ALERTS:-}" >"$out"; exit 0 ;;
  */acknowledge) exit "\${STUB_ACKNOWLEDGE:-0}" ;;
esac
n=$(wc -l <"$CALLS")
state=$(echo "$STUB_STATES" | tr ' ' '\\n' | sed -n "$((n - 1))p")
[ -n "$state" ] || state=$(echo "$STUB_STATES" | tr ' ' '\\n' | tail -n 1)
printf '{"id":"${ID}","state":"%s","error":{"code":"%s"}}' "$state" "\${STUB_CODE:-}" >"$out"
`,
);
chmodSync(join(bin, "curl"), 0o755);
// No waiting between two looks at the message.
writeFileSync(join(bin, "sleep"), "#!/bin/sh\nexit 0\n");
chmodSync(join(bin, "sleep"), 0o755);

function probe(args: string[], env: Record<string, string> = {}) {
  const calls = join(folder, `calls-${Math.random().toString(36).slice(2)}`);
  const sent = join(folder, `sent-${Math.random().toString(36).slice(2)}`);
  const configs = join(folder, `configs-${Math.random().toString(36).slice(2)}`);
  writeFileSync(calls, "");
  writeFileSync(configs, "");
  const result = spawnSync("sh", [script, ...args], {
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env["PATH"] ?? ""}`,
      HOME: folder,
      CALLS: calls,
      SENT: sent,
      CONFIGS: configs,
      LIBREDI_PROBE_TOKEN: TOKEN,
      LIBREDI_PROBE_URL: "http://api.invalid",
      STUB_STATES: "parsed mapped delivered",
      ...env,
    },
  });
  // Whatever happens, the token is never printed: cron mails what the probe prints.
  expect(result.stdout + result.stderr).not.toContain(TOKEN);
  return {
    status: result.status,
    configs: readFileSync(configs, "utf8"),
    out: result.stdout,
    err: result.stderr,
    calls: readFileSync(calls, "utf8").trim().split("\n").filter(Boolean),
    sent: (() => {
      try {
        return readFileSync(sent, "utf8");
      } catch {
        return "";
      }
    })(),
  };
}

const figures = () => readFileSync(join(metrics, "libredi_probe.prom"), "utf8");

describe("scripts/probe.sh", () => {
  it("sends a unique order to the test environment, follows it until it is delivered, and writes its figures", () => {
    const run = probe(["--partner", "7", "--metrics", metrics]);
    expect(run.err).toBe("");
    expect(run.status).toBe(0);
    expect(run.out).toMatch(
      new RegExp(`^OK: probe \\d{10}, message ${ID} delivered in \\d+ s\\n$`),
    );
    // The intake, then the message until it is delivered.
    expect(run.calls[0]).toMatch(
      /http:\/\/api\.invalid\/messages\?environment=test&partnerId=7&fileName=probe-\d{10}\.edi$/,
    );
    expect(run.calls[0]).toContain("Idempotency-Key: probe-");
    expect(run.calls.slice(1).every((call) => call.endsWith(`/messages/${ID}`))).toBe(true);
    // The token is in a file of options, for every call, never on the command line.
    expect(run.calls.join("\n")).not.toContain(TOKEN);
    expect(run.configs.split("\n").filter(Boolean)).toEqual(
      run.calls.map(() => `header = "Authorization: Bearer ${TOKEN}"`),
    );
    // The reference flow's order, made unique: its interchange reference and order number.
    expect(run.sent).toMatch(/\+P\d{10}'/);
    expect(run.sent).toContain("PRB-");
    expect(run.sent).not.toContain("IC000101");
    expect(figures()).toMatch(/^libredi_probe_success 1$/m);
    expect(figures()).toMatch(/^libredi_probe_last_success_timestamp_seconds \d+$/m);
    expect(figures()).toMatch(/^libredi_probe_duration_seconds \d+$/m);
    expect(figures()).toMatch(/^libredi_probe_first_run_timestamp_seconds \d+$/m);
  });

  it("says where the message stopped, exits 1, and keeps the time of the last success", () => {
    const before = figures().match(/^libredi_probe_last_success_timestamp_seconds (\d+)$/m)?.[1];
    const first = figures().match(/^libredi_probe_first_run_timestamp_seconds (\d+)$/m)?.[1];
    const run = probe(["--partner", "7", "--metrics", metrics, "--quiet"], {
      STUB_STATES: "parsed failed",
    });
    expect(run.status).toBe(1);
    expect(run.out).toBe("");
    expect(run.err).toContain(`message ${ID} is failed: its explanation is in the console`);
    expect(figures()).toMatch(/^libredi_probe_success 0$/m);
    expect(figures()).toContain(`libredi_probe_last_success_timestamp_seconds ${before}`);
    // The first run is the first one's, whatever comes after.
    expect(figures()).toContain(`libredi_probe_first_run_timestamp_seconds ${first}`);
    expect(figures()).not.toContain("libredi_probe_duration_seconds");
  });

  it("acknowledges the alert of its message that failed, and of that message only (#668)", () => {
    const incident = (char: string) => char.repeat(64);
    const alerts = JSON.stringify({
      items: [
        { incident: incident("a"), kind: "failed", messageId: ID.replace(/1$/, "2"), state: "failed" },
        { incident: incident("b"), kind: "failed", messageId: ID, state: "failed" },
      ],
    });
    const env = { STUB_STATES: "parsed failed", STUB_ALERTS: alerts };
    const run = probe(["--partner", "7"], env);
    expect(run.status).toBe(1);
    const acknowledged = run.calls.filter((call) => call.endsWith("/acknowledge"));
    expect(acknowledged).toHaveLength(1);
    expect(acknowledged[0]).toContain(`/environments/test/alerts/${incident("b")}/acknowledge`);
    expect(run.err).not.toContain("acknowledged");
    // Refused: said, and the failure of the probe still is what it exits with.
    const refused = probe(["--partner", "7"], { ...env, STUB_ACKNOWLEDGE: "22" });
    expect(refused.status).toBe(1);
    expect(refused.err).toContain("could not be acknowledged");
    expect(refused.err).toContain(`message ${ID} is failed`);
    // No alert of it (the alerts on failed messages are off there): nothing to acknowledge.
    const off = probe(["--partner", "7"], { ...env, STUB_ALERTS: '{"items":[]}' });
    expect(off.status).toBe(1);
    expect(off.calls.some((call) => call.endsWith("/acknowledge"))).toBe(false);
    expect(off.err).not.toContain("acknowledged");
  });

  it("gives up when the message is still in a step after the time allowed", () => {
    const run = probe(["--partner", "7", "--timeout", "0"], { STUB_STATES: "mapped" });
    expect(run.status).toBe(1);
    expect(run.err).toMatch(/still mapped after 0 seconds/);
  });

  it("says when the intake refuses the file", () => {
    const run = probe(["--partner", "7"], {
      STUB_INTAKE: "403",
      STUB_INTAKE_BODY: '{"title":"Forbidden","status":403}',
    });
    expect(run.status).toBe(1);
    expect(run.err).toContain("the intake answered 403: Forbidden");
  });

  it("makes a sample of its own unique, and refuses one it cannot", () => {
    const sample = join(folder, "sample.edi");
    writeFileSync(sample, "UNB+UNOA:3+A:14+B:14+301015:0830+@@PROBE@@'\n");
    const run = probe(["--partner", "7", "--sample", sample]);
    expect(run.status).toBe(0);
    expect(run.sent).toMatch(/\+\d{10}'/);
    writeFileSync(sample, "UNB+UNOA:3+A:14+B:14+301015:0830+FIXED'\n");
    expect(probe(["--partner", "7", "--sample", sample]).status).toBe(2);
  });

  it("removes from its sink what is older than an hour, only from a folder marked as its sink", () => {
    const sink = join(folder, "sink");
    mkdirSync(sink);
    const old = join(sink, "order-old.csv");
    const recent = join(sink, "order-recent.csv");
    writeFileSync(old, "");
    writeFileSync(recent, "");
    const twoHoursAgo = (Date.now() - 2 * 3600_000) / 1000;
    utimesSync(old, twoHoursAgo, twoHoursAgo);
    // Not marked: a mistyped --sink removes nothing, and says why.
    const refused = probe(["--partner", "7", "--sink", sink]);
    expect(refused.status).toBe(2);
    expect(refused.err).toContain(".libredi-probe-sink");
    expect(refused.calls).toEqual([]);
    expect(existsSync(old)).toBe(true);
    // Marked: the old file goes, the recent one and the mark, however old, stay.
    const mark = join(sink, ".libredi-probe-sink");
    writeFileSync(mark, "");
    utimesSync(mark, twoHoursAgo, twoHoursAgo);
    expect(probe(["--partner", "7", "--sink", sink]).status).toBe(0);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(recent)).toBe(true);
    expect(existsSync(mark)).toBe(true);
  });

  it("prints only the word of a state the api answers", () => {
    const run = probe(["--partner", "7", "--timeout", "0"], { STUB_STATES: "map$(;)\u0007ped" });
    expect(run.status).toBe(1);
    expect(run.err).toMatch(/still mapped after 0 seconds/);
  });

  it("refuses to run without a partner, a token, or with an id that is not one", () => {
    expect(probe([]).status).toBe(2);
    expect(probe(["--partner", "7"], { LIBREDI_PROBE_TOKEN: "" }).status).toBe(2);
    // Not the characters of a token: it would break out of curl's file of options.
    expect(
      probe(["--partner", "7"], { LIBREDI_PROBE_TOKEN: 'x"\nurl = "http://elsewhere' }).status,
    ).toBe(2);
    expect(probe(["--partner", "7&x=1"]).status).toBe(2);
    expect(probe(["--partner", "7", "--environment", "Prod uction"]).status).toBe(2);
  });
});
