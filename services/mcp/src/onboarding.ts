import { readFileSync } from "node:fs";
import type { LibrediApi } from "@libredi/api-client";
import { dataIn } from "@libredi/mcp-text";
import { parse } from "yaml";

/*
 * A partner put in place by an assistant through the tools alone, from its specification to a flow
 * that is ready for a person to promote, as a sequence of calls: no model is called. Used by
 * onboarding.test.ts against the api in memory, and by e2e/assistant.sh against a stack, where the
 * messages are processed and the files delivered. The partner, its guide and its samples are those
 * of examples/onboarding/fictitious-grocer, all invented.
 */

/** What the scenario needs of an assistant: a call of a tool. */
export interface Caller {
  call(
    name: string,
    args?: Record<string, unknown>,
  ): Promise<{ readonly text: string; readonly isError: boolean }>;
}

export interface OnboardingOptions {
  /** An assistant with the token of an admin of test. */
  readonly assistant: Caller;
  /** One whose token has production too: it may run the checks of a promotion, and no more. */
  readonly checker: Caller;
  /** The person who does what ADR 8 leaves to one, through the api and not through a tool. */
  readonly person: LibrediApi;
  /** Whether the messages are processed: false for an api without its worker. */
  readonly processed: boolean;
  readonly log: (step: string) => void;
}

const repository = (path: string) =>
  readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
const grocer = (path: string) => repository(`examples/onboarding/fictitious-grocer/${path}`);

const GUIDE = "fictitious-grocer guide 1.0";
const PARTNER = "Fictitious Grocer";
const ERP = "erp-orders";

interface Field {
  readonly expression?: string;
  readonly confidence?: string;
  readonly specRef?: object;
}
interface Draft {
  readonly fields: Record<string, Field>;
  readonly fixtures: readonly { readonly input: object; readonly expected: object }[];
}

/** The mapping an assistant drafts from the guide: its page numbers are those of the guide. */
function drafts(): { wrong: Draft; right: Draft } {
  const text = grocer("draft/mapping.yaml").replaceAll("fictitious-grocer.txt", GUIDE);
  const right = parse(text) as Draft;
  // The order number read where the message has none: the mistake the first message shows.
  const number = right.fields["documentNumber"] as Field;
  const expression = 'BGM.e7 ?? $error("BGM has no element 7")';
  const wrong = {
    ...right,
    fields: { ...right.fields, documentNumber: { ...number, expression } },
  };
  return { wrong, right };
}

function check(condition: unknown, what: string): asserts condition {
  if (!condition) throw new Error(`Onboarding: ${what}`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The value in the data of an answer. */
function data<T>(text: string): T {
  const inside = dataIn(text);
  check(inside !== undefined, `no data in: ${text}`);
  return JSON.parse(inside) as T;
}

/** The id an answer names: "Created partner 12 in test." */
function named(text: string): string {
  const id = /(?:Created|Kept as|Recorded as) \w+ ([\w-]+)|(?:Kept in test: \w+) ([\w-]+)/.exec(
    text,
  );
  check(id !== null, `no id in: ${text}`);
  return (id[1] ?? id[2]) as string;
}

export async function onboard(options: OnboardingOptions): Promise<{ flowId: string }> {
  const { person, processed, log } = options;
  const using = (caller: Caller) => ({
    /** A call that must work; its answer. */
    async ok(name: string, args: Record<string, unknown> = {}): Promise<string> {
      const answer = await caller.call(name, args);
      check(!answer.isError, `${name} was refused: ${answer.text}`);
      return answer.text;
    },
    /** A call that must be refused with a code; its answer. */
    async no(code: string, name: string, args: Record<string, unknown> = {}): Promise<string> {
      const answer = await caller.call(name, args);
      check(
        answer.isError && answer.text.startsWith(`Error ${code}: `),
        `${name} answers ${code}, got: ${answer.text}`,
      );
      return answer.text;
    },
  });
  const assistant = using(options.assistant);
  const checker = using(options.checker);

  /** A message once the worker is done with it. */
  async function settled(id: string) {
    type Message = { state: string; error: { code: string; message: string } | null };
    for (let tries = 0; tries < 90; tries++) {
      const message = data<Message>(await assistant.ok("get_message", { id }));
      if (["failed", "delivered", "duplicate"].includes(message.state)) return message;
      await sleep(1_000);
    }
    throw new Error(`Onboarding: message ${id} is not processed after 90 seconds`);
  }

  log("What the connection may do");
  check(
    /^Role admin, environments: test\./.test(await assistant.ok("get_connection")),
    "the assistant has the token of an admin of test",
  );

  log("The partner's guide and its samples, kept privately in test, and read");
  const guide = { name: GUIDE, content: grocer("specification.txt") };
  const guideId = named(await assistant.ok("ingest_specification", guide));
  check(
    named(await assistant.ok("ingest_specification", guide)) === guideId,
    "the same guide kept again is the one kept",
  );
  const samples = ["order-1001", "order-1002"].map((name) => ({
    name,
    content: grocer(`samples/${name}.edi`),
  }));
  const kept = [guideId];
  for (const sample of samples) {
    kept.push(named(await assistant.ok("ingest_specification", { ...sample, kind: "sample" })));
  }
  const read = dataIn(await assistant.ok("read_specification", { id: guideId })) ?? "";
  check(read.includes("Qualifier 2: the requested delivery date"), "the guide reads back whole");
  for (const { content } of samples) {
    const verdict = await assistant.ok("validate_sample", { content });
    check(verdict.startsWith("Valid: 0 errors"), `a sample of the partner is valid: ${verdict}`);
  }

  log("What is left to a person is refused, and said so");
  const inProduction = { environment: "production", name: PARTNER };
  await assistant.no("FORBIDDEN", "create_partner", inProduction);
  const planned = await checker.no("WOULD_BE_REFUSED", "create_partner", {
    ...inProduction,
    dry_run: true,
  });
  check(planned.includes("an assistant changes nothing in production"), "the dry run says why");
  const refused = await checker.no("FORBIDDEN", "create_partner", inProduction);
  check(refused.includes("a person does it"), "the refusal says who changes production");
  const secret = { kind: "sftp-remote", name: "grocer-sftp", settings: { password: "not-this" } };
  await assistant.no("REJECTED", "create_endpoint", secret);
  await assistant.no("PERSON_ONLY", "promote_flow", { id: "1" });

  log("The partner and the endpoints, in test");
  // Its identifier is forgotten: the first message will say so.
  const partnerId = named(await assistant.ok("create_partner", { name: PARTNER }));
  const sourceEndpointId = named(
    await assistant.ok("create_endpoint", {
      name: "grocer-sftp",
      kind: "sftp-remote",
      partnerId,
      settings: { host: "sftp.example.com", password: { stored: "password" } },
    }),
  );
  type Listed = { id: string; name: string };
  const known = data<Listed[]>(
    await assistant.ok("list_endpoints", { environment: "test", text: ERP }),
  ).find((endpoint) => endpoint.name === ERP);
  const destinationEndpointId =
    known?.id ?? named(await assistant.ok("create_endpoint", { name: ERP, kind: "local-folder" }));

  log("The mapping, drafted from the guide");
  check(
    (await assistant.ok("read_reference")).includes("# Mapping reference"),
    "the assistant reads how a mapping is written",
  );
  const { wrong, right } = drafts();
  const mappingId = named(
    await assistant.ok("create_mapping", { name: "Fictitious grocer ORDERS to order" }),
  );
  // Without the page a field comes from, nothing is kept.
  const { specRef: _, ...unsaid } = { ...(wrong.fields["documentNumber"] as Field) };
  await assistant.no("DRAFT_REFUSED", "create_mapping_version", {
    mappingId,
    document: { ...wrong, fields: { ...wrong.fields, documentNumber: unsaid } },
  });
  await assistant.ok("create_mapping_version", { mappingId, document: wrong });

  log("The flow, and a first file of the partner through it");
  const flow = {
    partnerId,
    name: "Fictitious grocer orders to the ERP",
    direction: "inbound",
    messageType: "ORDERS",
    messageVersion: "D.96A",
    sourceEndpointId,
    destinationEndpointId,
    settings: { format: parse(repository("examples/flows/orders-to-csv/orders.csv.yaml")) },
    mappings: [{ mappingId, version: 1 }],
  };
  await assistant.ok("create_flow", { ...flow, dry_run: true });
  const inTest = async () =>
    data<{ id: string; mappings: object[] }[]>(
      await assistant.ok("list_flows", { environment: "test", partnerId }),
    );
  check((await inTest()).length === 0, "a dry run creates nothing");
  const flowId = named(await assistant.ok("create_flow", flow));
  check(
    (await assistant.ok("create_flow", flow)).includes("is already as asked"),
    "the same flow asked again is given back",
  );
  const file = (at: number) => ({
    partnerId,
    fileName: `${samples[at]?.name}.edi`,
    content: samples[at]?.content,
    idempotency_key: `onboarding-${samples[at]?.name}`,
  });
  const first = named(await assistant.ok("send_test_file", file(0)));
  const identifiers = [{ scheme: "gln", qualifier: "14", value: "9520000000059" }];

  let input: object = right.fixtures[0]?.input ?? {};
  if (processed) {
    log("It fails: the sender is not an identifier of the partner. Corrected, and replayed");
    const unknown = await settled(first);
    check(unknown.error?.code === "SENDER_NOT_PARTNER", `failed for ${JSON.stringify(unknown)}`);
    const dryRun = { id: partnerId, identifiers, dry_run: true };
    await assistant.ok("update_partner", dryRun);
  }
  const identified = async () => {
    const listed = { environment: "test", text: "9520000000059" };
    return data<object[]>(await assistant.ok("list_partners", listed)).length;
  };
  check((await identified()) === 0, "the partner has no identifier yet");
  await assistant.ok("update_partner", { id: partnerId, identifiers });
  check((await identified()) === 1, "the partner has its identifier");
  const replay = async (messageId: string, key: string) => {
    const call = { messageIds: [messageId], idempotency_key: key };
    const answer = await assistant.ok("replay_messages", call);
    const again = await assistant.ok("replay_messages", call);
    check(again.startsWith("0 replayed, 1 replayed before"), "the same key replays once");
    return data<{ replayId: string }[]>(answer)[0]?.replayId as string;
  };
  let failed = first;
  if (processed) {
    failed = await replay(first, "onboarding-sender");
    log("It fails again: an expression of the mapping. Read, and run on the message itself");
    const stopped = await settled(failed);
    check(stopped.state === "failed", `the draft fails: ${JSON.stringify(stopped)}`);
    const problems = await assistant.ok("get_message_history", { id: failed });
    check(problems.includes("BGM has no element 7"), `the history says why: ${problems}`);
    type Documents = { edifact: { sha256: string } | null }[];
    const [document] = data<Documents>(
      await assistant.ok("get_message_history", { id: failed, part: "documents" }),
    );
    const sha256 = document?.edifact?.sha256;
    check(sha256 !== undefined, "the message has its EDIFACT tree");
    input = data<object>(await assistant.ok("read_message_file", { id: failed, sha256 }));
  }
  const run = { mappingId, input };
  await assistant.no("MAPPING_STOPPED", "run_mapping", { ...run, version: 1 });

  log("The mapping corrected, tried on the same message and on its fixtures");
  await assistant.ok("create_mapping_version", { mappingId, document: right });
  const output = data<{ documentNumber?: string }>(
    await assistant.ok("run_mapping", { ...run, version: 2 }),
  );
  check(output.documentNumber === "GC-1001", `the order number: ${JSON.stringify(output)}`);
  for (const fixture of right.fixtures) {
    const given = data<object>(
      await assistant.ok("run_mapping", { mappingId, version: 2, input: fixture.input }),
    );
    check(
      JSON.stringify(given) === JSON.stringify(fixture.expected),
      `a fixture gives what it expects: ${JSON.stringify(given)}`,
    );
  }
  await assistant.ok("update_flow", { id: flowId, mappings: [{ mappingId, version: 2 }] });
  check(
    JSON.stringify((await inTest())[0]?.mappings) === JSON.stringify([{ mappingId, version: 2 }]),
    "the flow runs version 2",
  );

  if (processed) {
    log("The message replayed, then the second sample: both delivered to the ERP");
    const delivered = [await replay(failed, "onboarding-mapping")];
    delivered.push(named(await assistant.ok("send_test_file", file(1))));
    const rows: string[] = [];
    for (const id of delivered) {
      const message = await settled(id);
      check(message.state === "delivered", `${id} is delivered: ${JSON.stringify(message)}`);
      const [written] = data<{ sha256: string }[]>(
        await assistant.ok("get_message_history", { id, part: "files" }),
      );
      const sha256 = written?.sha256;
      rows.push(dataIn(await assistant.ok("read_message_file", { id, sha256 })) ?? "");
    }
    check(rows[0]?.includes("GC-1001"), `the first order: ${rows[0]}`);
    check(
      rows[1]?.includes("L;1;9520000010041;;SAMPLE CHEESE BY WEIGHT;12,5;KGM;14,20"),
      `the second order, its line by weight: ${rows[1]}`,
    );
    const { idempotency_key: __, ...sameBytes } = file(1);
    const again = await assistant.ok("send_test_file", sameBytes);
    check(again.includes("a duplicate of"), `the same bytes are a duplicate: ${again}`);
  }

  log("Ready? Production lacks the endpoint, which a person creates there");
  const early = await checker.ok("check_promotion", { id: flowId });
  check(
    early.startsWith("Not ready.") && early.includes(ERP),
    `the checks say what production lacks: ${early}`,
  );
  const production = { environment: "production" };
  for (const [name, kind] of [
    ["grocer-sftp", "sftp-remote"],
    [ERP, "local-folder"],
  ] as const) {
    const { items } = await person.listEndpoints({ params: production });
    if (!items.some((endpoint) => endpoint.name === name)) {
      await person.createEndpoint({ params: production, body: { name, kind } });
    }
  }
  const ready = await checker.ok("check_promotion", { id: flowId });
  check(ready.startsWith("Ready: a person can promote it"), `the flow is ready: ${ready}`);
  const flowsOf = async () =>
    data<{ name: string }[]>(await checker.ok("list_flows", production)).filter(
      (one) => one.name === flow.name,
    );
  check((await flowsOf()).length === 0, "nothing was promoted by a tool");

  log("A person promotes; the assistant reads that it runs, and what was done");
  await promote(person, flowId);
  check((await flowsOf()).length === 1, "production has the flow");
  const versions = data<{ version: number; status: string }[]>(
    await assistant.ok("list_mapping_versions", { mappingId }),
  );
  check(
    versions.map(({ version, status }) => `${version} ${status}`).join() === "2 promoted,1 draft",
    `version 2 is promoted, and version 1 is not: ${JSON.stringify(versions)}`,
  );
  type Entry = { via: string; outcome: string; details: { tool?: string } };
  /** Whether the audit log has an entry, from the newest to the first of the run. */
  const logged = async (action: string, is: (entry: Entry) => boolean): Promise<boolean> => {
    for (let cursor: string | undefined; ; ) {
      const page: string = await checker.ok("list_audit_log", {
        action,
        limit: 100,
        ...(cursor === undefined ? {} : { cursor }),
      });
      if (data<Entry[]>(page).some(is)) return true;
      cursor = /call again with cursor (\S+)\./.exec(page)?.[1];
      if (cursor === undefined) return false;
    }
  };
  check(
    await logged(
      "mcp.call",
      ({ outcome, details }) => outcome === "refused" && details.tool === "create_partner",
    ),
    "the refused change of production is in the audit log, with its tool",
  );
  check(
    await logged("flow.promote", ({ via, outcome }) => via === "api" && outcome === "success"),
    "the promotion is recorded as the person's",
  );

  log("The guide and the samples deleted");
  for (const id of kept) await assistant.ok("delete_specification", { id });
  const left = await assistant.ok("list_specifications");
  check(!left.includes(GUIDE), "nothing of the partner's guide is left");
  return { flowId };
}

/**
 * A person promotes what the report they read says: the api asks for the digest of that report, when it
 * gives one (#687), so that nothing else is promoted.
 */
export async function promote(person: LibrediApi, flowId: string): Promise<void> {
  const params = { environment: "test", id: flowId };
  const { digest } = (await person.checkFlowPromotion({ params })) as { digest?: string };
  const reviewed = digest === undefined ? {} : { body: { reviewed: digest } };
  await person.promoteFlow({ params, ...reviewed } as Parameters<LibrediApi["promoteFlow"]>[0]);
}
