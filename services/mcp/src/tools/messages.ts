import { ApiError, type LibrediApi } from "@libredi/api-client";
import { z } from "zod";
import {
  bytesOf,
  contentProblems,
  cursorInput,
  cursorPage,
  environment,
  given,
  idempotencyKey,
  ifThere,
  inParts,
  itemId,
  join,
  keyed,
  listed,
  MESSAGE_EXAMPLE,
  NOTHING,
  pageInput,
  pageOf,
  refusal,
  result,
  say,
  searched,
  startInput,
  TEXT_PART,
  type Toolbox,
  testEnvironment,
} from "../tool.ts";
import { chainOf, missingVersions } from "./chain.ts";

const states = [
  "received",
  "duplicate",
  "parsed",
  "validated",
  "mapped",
  "delivered",
  "acknowledged",
  "failed",
] as const;

/** The largest file of a message read through this server: it is held whole to be given in parts. */
export const MAX_FILE_BYTES = 4 * 1024 * 1024;
/** The largest file sent through this server: its base64 fits in a request (http.ts). */
const MAX_SENT_BYTES = 1024 * 1024;
/** Partners given one by one by message_statistics, those with the most messages first. */
const PARTNERS_COUNTED = 50;

const SHA256 = /^[0-9a-f]{64}$/;
const MESSAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * The bytes of a file as text: UTF-8, else ISO-8859-1 when it holds no control character (EDIFACT
 * of UNOC, a Windows export), else base64.
 */
export function readable(bytes: Uint8Array): { text: string; encoding: string } {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (!text.includes("\u0000")) return { text, encoding: "UTF-8" };
  } catch {
    // Not UTF-8: read below.
  }
  const binary = bytes.some(
    (byte) => (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d) || byte === 0x7f,
  );
  return binary
    ? { text: Buffer.from(bytes).toString("base64"), encoding: "base64" }
    : { text: Buffer.from(bytes).toString("latin1"), encoding: "ISO-8859-1" };
}

const mappings = z
  .array(
    z.strictObject({
      mappingId: z.string().min(1).max(64),
      version: z.int().min(1).max(999_999_999),
    }),
  )
  .min(1)
  .max(10)
  .optional()
  .describe(
    'The mapping versions to run instead of those each message\'s flow runs now, in order, such as [{"mappingId": "12", "version": 3}]. Leave it out after fixing the flow.',
  )
  .meta({ examples: [[{ mappingId: "12", version: 3 }]] });

/** A moment, with any offset: the API takes UTC. */
const time = (what: string) =>
  z.iso
    .datetime({ offset: true })
    .meta({ examples: ["2030-10-15T00:00:00Z"] })
    .transform((value) => new Date(value).toISOString())
    .optional()
    .describe(what);

type ReplayBody = Parameters<LibrediApi["replayMessages"]>[0]["body"];
type OneReplayBody = Parameters<LibrediApi["replayMessage"]>[0]["body"];
const ONE_FOR_A_FLOW = say`flowId is for one message: replay each in a call of its own`;

/** What was received, what happened to it, and sending it again in test. */
export function registerMessageTools(tools: Toolbox): void {
  tools.read({
    name: "list_messages",
    title: "List messages",
    description:
      "Lists the messages of one environment, newest first, a page at a time (up to 100). Use it to find a message by its state, its partner, its file name or when it came, not to count them, which message_statistics does; for what waits for a person, list_incidents. Each message gives its id, direction, state, partner, file name, size and reception time; the answer says the `cursor` of the next page.",
    input: {
      environment,
      state: z.enum(states).optional().describe("Only messages in this state."),
      partnerId: itemId("Only messages of this partner (its id, from list_partners).").optional(),
      text: searched(
        "Found in the file name, or the start of an id (8 characters or more).",
        "ORDERS-2030",
      ),
      receivedFrom: time("Received at or after this time, such as `2030-10-15T00:00:00Z`."),
      receivedTo: time("Received before this time."),
      limit: z.int().min(1).max(100).default(50).describe("Messages per page, 50 by default."),
      cursor: cursorInput,
    },
    run: async ({ text, limit, ...input }, api) => {
      const page = await api.listMessages({
        query: {
          ...given(input),
          ...(text === undefined ? {} : { q: text }),
          limit: String(limit),
        },
      });
      return cursorPage(page, say`messages`);
    },
  });

  tools.read({
    name: "get_message",
    title: "Read a message",
    description:
      "Gives what the API records of one message: environment, direction, partner, endpoint, file name, size, SHA-256, state, the original it duplicates or replays, reception time; why it failed (`error`: code, plain-language message, how many problems); `processedWith`, the flow and the mapping versions (id, mapping, name, number) that mapped it, null until it is mapped; for a replay, `replayedWith`, the versions it was given; the messages that replay it; `acknowledgements` (CONTRL), for a message sent to a partner whether one was asked for, since when it is awaited and the partner's last answer, for a message received our last answer and whether the partner got it; and how many moves, documents, output files and acknowledgements get_message_history has of it. Start here when a message failed; it does not say where in the file: get_message_history gives the problems with their place, and read_message_file the file.",
    input: {
      id: itemId("The message id (a UUID), from list_messages or list_incidents.", MESSAGE_EXAMPLE),
    },
    run: async (input, api) => {
      const params = { params: { id: input.id } };
      const message = await api.getMessage(params);
      // What happened to it, when the history can be read: the message is given either way.
      let history: Awaited<ReturnType<typeof api.getMessageHistory>>;
      try {
        history = await api.getMessageHistory(params);
      } catch (error) {
        // A moment's trouble only: what will not change is said as it is.
        const passing = (status: number) => status === 0 || status === 429 || status >= 500;
        if (!(error instanceof ApiError && passing(error.status))) throw error;
        return result(
          say`Its history could not be read now (why in detail, the versions that mapped it, its replays): call again in a moment.`,
          { value: message },
        );
      }
      // The error without its issues, which quote the file: get_message_history gives them.
      const error =
        history.error === null
          ? null
          : {
              code: history.error.code,
              message: history.error.message,
              issueCount: history.error.issueCount,
            };
      return result(say`Message ${message.id} of ${message.environment} is ${message.state}.`, {
        value: {
          ...message,
          error,
          processedWith: history.processedWith,
          replayedWith: history.replayedWith,
          replays: history.replays,
          acknowledgements: {
            requested: history.acknowledgements.requested,
            awaitedSince: history.acknowledgements.awaitedSince,
            last: history.acknowledgements.items.at(-1) ?? null,
          },
          history: {
            moves: history.transitions.length,
            documents: history.documents.length,
            files: history.outputs.reduce((count, output) => count + output.files.length, 0),
            acknowledgements: history.acknowledgements.count,
          },
        },
      });
    },
  });

  tools.read({
    name: "get_message_history",
    title: "Read what happened to a message",
    description:
      "Gives one part of the history of a message, a page at a time: `problems`, why it failed and the first problems of its file, each with its code, the segment and element, what was expected and found, and the byte offset in the file; `moves`, every move between states with the component, the flow and the mapping versions; `documents`, the documents of the file with the SHA-256 of their EDIFACT tree and of their canonical form; `files`, the output files with their SHA-256 and when they were delivered; `acknowledgements`, each CONTRL we sent for it, with what became of its delivery, or that the partner sent for it, with its SHA-256. Use it after get_message. It gives no content: read_message_file does, by the SHA-256.",
    input: {
      id: itemId("The message id (a UUID).", MESSAGE_EXAMPLE),
      part: z
        .enum(["problems", "moves", "documents", "files", "acknowledgements"])
        .default("problems")
        .describe("Which part of the history, `problems` by default."),
      ...pageInput,
    },
    run: async (input, api) => {
      const history = await api.getMessageHistory({ params: { id: input.id } });
      if (input.part === "problems") {
        if (history.error === null) return result(say`The message has no error now.`);
        const page = pageOf(history.error.issues, input, say`problems kept`);
        const all = history.error.issueCount;
        const found = all === null ? NOTHING : say` The worker found ${all} in the file.`;
        return result(say`${page.said}${found}`, {
          value: {
            code: history.error.code,
            message: history.error.message,
            problems: page.items,
          },
        });
      }
      if (input.part === "moves") {
        const page = pageOf(history.transitions, input, say`moves, oldest first`);
        const cut = history.transitionsTruncated
          ? say` The message has more than the API gives.`
          : NOTHING;
        return result(say`${page.said}${cut}`, { items: page.items });
      }
      if (input.part === "documents") {
        const page = pageOf(history.documents, input, say`documents`);
        return result(say`${page.said}`, { items: page.items });
      }
      if (input.part === "acknowledgements") {
        const { count, items } = history.acknowledgements;
        const page = pageOf(items, input, say`acknowledgements, oldest first`);
        const cut =
          count > items.length ? say` The message has ${count}: these are the last.` : NOTHING;
        return result(say`${page.said}${cut}`, { items: page.items });
      }
      const files = history.outputs.flatMap((output) =>
        output.files.map((file) => ({
          ...file,
          output: output.version,
          mappings: output.mappings.map((m) => `${m.mappingId}@${m.version}`),
        })),
      );
      const page = pageOf(files, input, say`output files, oldest first`);
      return result(say`${page.said}`, { items: page.items });
    },
  });

  tools.read({
    name: "read_message_file",
    title: "Read the file of a message",
    description: `Gives a file of a message, ${TEXT_PART} characters at a time from \`start\`: the file as it was received or, with the \`sha256\` that get_message_history gives, a document in its EDIFACT or canonical form (JSON), an output file or an acknowledgement (CONTRL). As text in UTF-8 or ISO-8859-1, else in base64, whose parts are joined before they are decoded. Files over 4 MiB are not read here: a person downloads them in the console. Use it when the problems get_message_history gives are not enough, or to take an input for run_mapping. It is the partner's business data: read only what you need.`,
    input: {
      id: itemId("The message id (a UUID).", MESSAGE_EXAMPLE),
      sha256: z
        .string()
        .regex(SHA256)
        .optional()
        .describe(
          "A document, an output file or an acknowledgement of the message; the file received by default.",
        )
        .meta({ examples: ["ab".repeat(32)] }),
      start: startInput,
    },
    run: async (input, api) => {
      const params = { id: input.id };
      const message = await api.getMessage({ params });
      let size = message.size;
      const received = input.sha256 === undefined || input.sha256 === message.fileSha256;
      if (!received) {
        const history = await api.getMessageHistory({ params });
        const known = [
          ...history.documents.flatMap((document) => [document.edifact, document.canonical]),
          ...history.outputs.flatMap((output) => output.files),
          ...history.acknowledgements.items.map((acknowledgement) => acknowledgement.file),
        ].find((file) => file?.sha256 === input.sha256);
        if (known === undefined || known === null) {
          return refusal(
            "NOT_FOUND",
            say`The message has no document, output file or acknowledgement with this SHA-256.`,
            say`get_message_history lists them (parts documents, files and acknowledgements).`,
          );
        }
        size = known.size;
      }
      if (size > MAX_FILE_BYTES) {
        return refusal(
          "TOO_LARGE",
          say`The file is ${size} bytes, over the ${MAX_FILE_BYTES} read here.`,
          say`Ask a person to download it from the message's page in the console.`,
        );
      }
      const bytes = received
        ? await api.getMessageContent({ params })
        : await api.getMessageFile({ params: { ...params, sha256: input.sha256 as string } });
      const { text, encoding } = readable(bytes);
      if (text.length === 0) return result(say`The file is empty.`);
      return inParts(
        say`${received ? say`The file received` : say`The file`}, ${size} bytes, as ${encoding}`,
        text,
        input.start,
      );
    },
  });

  tools.read({
    name: "message_statistics",
    title: "Count messages",
    description: `Counts the messages one environment received in the last days (7 by default), by state and by partner. Use it to see whether messages are failing or piling up, and for which partner (the ${PARTNERS_COUNTED} with the most messages are given one by one); it names no message: list_messages and list_incidents do.`,
    input: {
      environment,
      days: z.int().min(1).max(90).default(7).describe("1 to 90 days, 7 by default."),
    },
    run: async (input, api) => {
      const counts = await api.getMessageCounts({
        query: { environment: input.environment, days: String(input.days) },
      });
      const { items } = await api.listPartners({ params: { environment: input.environment } });
      const names = new Map(items.map((partner) => [partner.id, partner.name]));
      const byState: Record<string, number> = {};
      const partners = new Map<string | null, { total: number; states: Record<string, number> }>();
      let total = 0;
      for (const { partnerId, state, count } of counts.rows) {
        total += count;
        byState[state] = (byState[state] ?? 0) + count;
        const of = partners.get(partnerId) ?? { total: 0, states: {} };
        of.total += count;
        of.states[state] = (of.states[state] ?? 0) + count;
        partners.set(partnerId, of);
      }
      const byPartner = [...partners]
        .sort(([, a], [, b]) => b.total - a.total)
        .map(([partnerId, of]) => ({
          partnerId,
          name: partnerId === null ? null : (names.get(partnerId) ?? null),
          total: of.total,
          ...of.states,
        }));
      const others = byPartner.length - PARTNERS_COUNTED;
      const more =
        others > 0
          ? say` The ${PARTNERS_COUNTED} partners with the most are given, and ${others} more are not.`
          : NOTHING;
      return result(
        say`${total} messages in ${input.environment} since ${counts.since}, ${byState["failed"] ?? 0} of them failed.${more}`,
        {
          value: {
            total,
            byState,
            // No id: the partner is not known yet, or the file comes from the ERP.
            byPartner: byPartner.slice(0, PARTNERS_COUNTED),
          },
        },
      );
    },
  });

  tools.action({
    name: "replay_messages",
    title: "Replay messages in test",
    description:
      "Replays 1 to 100 messages of a test environment: each runs again from its file, as a new message linked to the original. Use it once the cause of a failure is fixed (the partner's identifiers, an endpoint, the flow, its mapping), and not to try an input, which run_mapping does without a message. Only `failed`, `delivered` and `acknowledged` messages are replayed. One whose file was delivered already, or is on its way by another replay, is refused (WOULD_DELIVER_AGAIN): name it in `deliverAgain` once the user wants the file delivered a second time. One that had no flow runs the flow that handles it now; when several could, it is refused (FLOW_AMBIGUOUS): replay it alone, with `flowId`. Gives what became of each message, with the id of its replay: follow it with get_message. In production a person replays, in the console.",
    input: {
      environment: testEnvironment,
      messageIds: z
        .array(z.string().regex(MESSAGE_ID))
        .min(1)
        .max(100)
        .describe("The ids of the messages to replay.")
        .meta({ examples: [[MESSAGE_EXAMPLE]] }),
      deliverAgain: z
        .array(z.string().regex(MESSAGE_ID))
        .max(100)
        .optional()
        .describe(
          "Those of `messageIds` whose file the user wants delivered again, although it was delivered already or is on its way.",
        )
        .meta({ examples: [[MESSAGE_EXAMPLE]] }),
      flowId: itemId(
        "For one message that had no flow, when several could handle it: the one that does (its id, from list_flows).",
      ).optional(),
      mappings,
      reason: z
        .string()
        .min(1)
        .max(500)
        .optional()
        .describe("Why, for the people who read the history of the messages.")
        .meta({ examples: ["The mapping now reads the second BGM."] }),
      idempotency_key: z
        .string()
        .regex(/^[A-Za-z0-9._:-]{1,200}$/)
        .describe(
          "Chosen by you, one for each replay you decide, such as `fix-bgm-2030-10-15`: the same call sent again with it gives back the replays already made, and never replays twice.",
        )
        .meta({ examples: ["fix-bgm-2030-10-15"] }),
    },
    role: "operator",
    outside: true,
    idempotent: true,
    plan: async (input, api) => {
      // Each message is read: twenty are enough to see what a mistake would do.
      const looked = input.messageIds.slice(0, 20);
      const messages = await Promise.all(
        looked.map((id) =>
          ifThere(api.getMessage({ params: { id } })).then((message) => ({
            id,
            state: message?.state,
            environment: message?.environment,
          })),
        ),
      );
      const chosen = input.mappings ?? [];
      const replayable = ["failed", "delivered", "acknowledged"];
      const refused = messages.filter(
        (m) => m.environment !== input.environment || !replayable.includes(m.state ?? ""),
      );
      const unread = input.messageIds.length - looked.length;
      const again = messages.filter(
        ({ id, state }) =>
          (state === "delivered" || state === "acknowledged") &&
          !(input.deliverAgain ?? []).includes(id),
      );
      return {
        would: say`replay ${input.messageIds.length} messages in ${input.environment} with ${
          input.mappings === undefined
            ? say`the versions their flows run now`
            : listed(input.mappings.map((m) => `${m.mappingId}@${m.version}`))
        }${unread > 0 ? say` (the first ${looked.length} were looked at)` : NOTHING}`,
        details: messages,
        problems: [
          ...(input.flowId !== undefined && input.messageIds.length > 1 ? [ONE_FOR_A_FLOW] : []),
          ...refused.map((m) =>
            m.environment === input.environment
              ? say`message ${m.id} is ${m.state ?? say`unknown`}, not failed, delivered or acknowledged`
              : say`there is no message ${m.id} in ${input.environment}`,
          ),
          ...again
            .filter((m) => !refused.includes(m))
            .map(
              (m) =>
                say`message ${m.id} is ${m.state ?? say`unknown`}: its file would be delivered again (ask the user, then name it in deliverAgain)`,
            ),
          ...missingVersions(chosen, await chainOf(chosen, api)),
        ],
      };
    },
    run: async (input, api) => {
      const [id, ...others] = input.messageIds;
      if (input.flowId !== undefined && id !== undefined) {
        if (others.length > 0) {
          return refusal("INVALID_ARGUMENTS", say`Nothing was replayed.`, say`${ONE_FOR_A_FLOW}.`);
        }
        const replay = await api.replayMessage({
          params: { environment: input.environment, id },
          headers: { "Idempotency-Key": input.idempotency_key },
          body: given({
            flowId: input.flowId,
            deliverAgain: (input.deliverAgain ?? []).includes(id) ? true : undefined,
            mappings: input.mappings,
            reason: input.reason,
          }) as OneReplayBody,
        });
        return result(
          say`Replayed with flow ${input.flowId}, now or before with this key. Follow the replay with get_message (its id is replayId).`,
          { items: [{ messageId: id, replayId: replay.id }] },
        );
      }
      const body = given({
        messageIds: input.messageIds,
        deliverAgain: input.deliverAgain,
        mappings: input.mappings,
        reason: input.reason,
      }) as unknown as ReplayBody;
      const done = await api.replayMessages({
        params: { environment: input.environment },
        headers: { "Idempotency-Key": input.idempotency_key },
        body,
      });
      const why = say`Once what each detail says is fixed, the same call with the same key replays those refused, and only them.`;
      const items = done.items;
      if (done.replayed + done.alreadyReplayed === 0) {
        return refusal("REJECTED", say`None of the ${done.refused} was replayed.`, why, { items });
      }
      return result(
        say`${done.replayed} replayed, ${done.alreadyReplayed} replayed before with this key, ${done.refused} refused.${done.refused === 0 ? NOTHING : say` Those refused were not replayed. ${why}`} Follow each replay with get_message (its id is replayId).`,
        { items },
      );
    },
  });

  tools.action({
    name: "send_test_file",
    title: "Send a file as a partner, in test",
    description:
      "Gives a file to a test environment as if the partner had sent it: it is archived, recorded as a message and processed by the partner's flow, whose output goes to the flow's test endpoint. Use it to try a whole flow; to check a file alone use validate_sample, and a mapping alone run_mapping. A file the partner already sent is recorded as a duplicate and not processed: use replay_messages for it. Gives the message: read get_message a few seconds later for its state.",
    input: {
      environment: testEnvironment,
      partnerId: itemId("The partner it comes from (its id, from list_partners)."),
      fileName: z
        .string()
        .min(1)
        .max(200)
        .describe("The name of the file.")
        .meta({ examples: ["order-1.edi"] }),
      content: z
        .string()
        .min(1)
        .max(1_400_000)
        .describe(
          "The file, 1 MiB at most: EDIFACT, or what the partner sends. Invented or anonymized data.",
        )
        .meta({ examples: ["UNB+UNOC:3+9520000000011:14+9520000000035:14+301015:0800+1'"] }),
      encoding: z
        .enum(["text", "base64"])
        .default("text")
        .describe("`text` (sent as UTF-8) or `base64` (the exact bytes)."),
      idempotency_key: idempotencyKey,
    },
    role: "operator",
    outside: true,
    idempotent: false,
    plan: async (input, api) => {
      const { items } = await api.listPartners({ params: { environment: input.environment } });
      const partner = items.find((known) => known.id === input.partnerId);
      const size = bytesOf(input.content, input.encoding).byteLength;
      return {
        would: say`send a file of ${size} bytes in ${input.environment} as partner ${input.partnerId}`,
        ...(partner === undefined ? {} : { details: { partner: partner.name } }),
        problems: [
          ...contentProblems(input.content, input.encoding),
          ...(partner === undefined
            ? [say`there is no partner ${input.partnerId} in ${input.environment}`]
            : []),
          ...(size > MAX_SENT_BYTES
            ? [say`the file is ${size} bytes, over the 1 MiB of a call`]
            : []),
        ],
      };
    },
    run: async (input, api) => {
      const problems = contentProblems(input.content, input.encoding);
      const size = bytesOf(input.content, input.encoding).byteLength;
      if (size > MAX_SENT_BYTES) {
        return refusal(
          "TOO_LARGE",
          say`Nothing was sent: the file is ${size} bytes, over the 1 MiB of a call.`,
          say`Give a shorter one; a larger file comes through the partner's endpoint.`,
        );
      }
      if (problems.length > 0) {
        return refusal(
          "INVALID_ARGUMENTS",
          say`Nothing was sent: ${join(problems, "; ")}.`,
          say`Give the exact bytes in base64, or the text with encoding text.`,
        );
      }
      const message = await api.receiveMessage({
        query: {
          environment: input.environment,
          partnerId: input.partnerId,
          fileName: input.fileName,
        },
        ...keyed(input.idempotency_key),
        body: bytesOf(input.content, input.encoding),
      });
      return result(
        message.state === "duplicate"
          ? say`Recorded as message ${message.id}, a duplicate of ${message.duplicateOf ?? say`another`}: this partner already sent these bytes, and they are not processed again. Use replay_messages on the original.`
          : say`Recorded as message ${message.id} (${message.state}). Read get_message in a few seconds for how it went.`,
      );
    },
  });
}
