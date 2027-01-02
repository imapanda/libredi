import { STATUS_CODES } from "node:http";
import { errorDetails, errorFields } from "@libredi/service-kit";
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ZodError } from "zod";
import type { Problem, ValidationIssue } from "./schemas.ts";
import { retryAfterSeconds, unavailable } from "./unavailable.ts";

/** What a caller reads of a failure of the api: the log says the rest, under the request id. */
const FAILED = "The server could not process the request. Quote the request id to report it.";

export const PROBLEM_TYPE = "application/problem+json; charset=utf-8";

type Location = ValidationIssue["location"];
const LOCATIONS: readonly Location[] = ["body", "querystring", "params", "headers"];

/** Parts of a request that an answer says are wrong, and the length of what it says of each. */
const MOST_ISSUES = 20;
const LONGEST_MESSAGE = 300;

/** JSON Pointer (RFC 6901) of a Zod issue path. */
function pointer(path: readonly PropertyKey[]): string {
  return path
    .map((part) => `/${String(part).replaceAll("~", "~0").replaceAll("/", "~1")}`)
    .join("");
}

/**
 * Sends an RFC 9457 problem document. `type` stays about:blank; `code` is the reason for a program,
 * one of the contract's (`Problem.code`), for what a caller should tell apart.
 */
export function sendProblem(
  request: FastifyRequest,
  reply: FastifyReply,
  status: number,
  fields: Partial<Pick<Problem, "code" | "detail" | "errors" | "promotion">> = {},
): FastifyReply {
  const problem: Problem = {
    type: "about:blank",
    title: STATUS_CODES[status] ?? "Error",
    status,
    requestId: request.id,
    ...fields,
  };
  // The body is serialized here: the route's response schema describes the success, not this.
  return reply.code(status).type(PROBLEM_TYPE).serializer(JSON.stringify).send(problem);
}

function validationIssues(error: ZodError, location: Location): ValidationIssue[] {
  // Bounded: a message names the keys that the schema does not know, as many as the caller sent.
  return error.issues.slice(0, MOST_ISSUES).map((issue) => ({
    location,
    ...(issue.path.length > 0 ? { path: pointer(issue.path).slice(0, LONGEST_MESSAGE) } : {}),
    message:
      issue.message.length > LONGEST_MESSAGE
        ? `${issue.message.slice(0, LONGEST_MESSAGE).toWellFormed()}…`
        : issue.message,
  }));
}

/** The codes of a connection that the other side closed. */
const CLOSED = new Set(["ECONNRESET", "EPIPE", "ECONNABORTED"]);

/**
 * Whether an error is that of the caller's own connection, which it closed: writing to it fails as
 * writing to the database does. Any other error stays what it is, though the caller has left: one
 * that did not wait for a database that hangs must not hide it.
 */
const leftByItsClient = (request: FastifyRequest, error: unknown): boolean =>
  request.socket?.destroyed === true && CLOSED.has(String((error as { code?: unknown }).code));

/**
 * A path that Fastify refuses before it finds a route: percent-encoding that is no text, or a part
 * longer than any id. A problem document, as every error; without the path, which it would quote.
 */
export function refusePath(error: FastifyError, request: FastifyRequest, reply: FastifyReply) {
  const status = error.statusCode ?? 500;
  if (status >= 500) {
    request.log.error(errorFields(error), "request failed");
    return sendProblem(request, reply, 500, { detail: FAILED });
  }
  request.log.info(errorFields(error), "request refused: its path cannot be read");
  return sendProblem(request, reply, status, {
    detail:
      status === 414
        ? "A part of the path is longer than any id of the api."
        : "The path is not a URL the api reads.",
  });
}

/** The code of a problem that programs tell apart, when the error gives one (`problemCode`). */
function codeOf(error: unknown): Pick<Problem, "code"> {
  const code = (error as { problemCode?: unknown }).problemCode;
  return typeof code === "string" ? { code } : {};
}

/** Every error leaves the service as a problem document; server errors hide their details. */
export function registerProblemHandlers(app: FastifyInstance): void {
  app.setNotFoundHandler((request, reply) => sendProblem(request, reply, 404));

  app.setErrorHandler((error: FastifyError, request, reply) => {
    const context = (error as { validationContext?: string }).validationContext;
    if (error instanceof ZodError) {
      const location = LOCATIONS.find((name) => name === context) ?? "body";
      return sendProblem(request, reply, 400, {
        detail: `The ${location} of the request does not match the schema.`,
        errors: validationIssues(error, location),
      });
    }
    // An archived file being removed by retention while it is recorded again (packages/db 0021):
    // the caller stores it again and retries.
    if ((error as { code?: unknown }).code === "55P03") {
      request.log.warn(errorFields(error), "request refused: an archived file is being removed");
      reply.header("retry-after", "5");
      return sendProblem(request, reply, 503, {
        detail:
          "An archived file of this request is being removed by retention: send the request again.",
      });
    }
    // A statement that ran past the api's statement_timeout (server.ts): too much was asked for, or
    // the database is too busy. The caller can ask for less, or later.
    if ((error as { code?: unknown }).code === "57014") {
      // For the operator: a query that often takes this long needs an index or a larger machine.
      request.log.error(errorFields(error), "request stopped: the database took too long");
      reply.header("retry-after", "30");
      return sendProblem(request, reply, 503, {
        detail:
          "The database took too long to answer, and the request was stopped. Ask for less at once (a shorter period, a filter), or try again later.",
      });
    }
    const status = error.statusCode ?? 500;
    if (status >= 400 && status < 500) {
      return sendProblem(request, reply, status, {
        // The limit per client address (@fastify/rate-limit), which has set Retry-After.
        ...(status === 429 ? { code: "RATE_LIMITED" } : {}),
        ...codeOf(error),
        detail: error.message,
      });
    }
    const down = leftByItsClient(request, error) ? undefined : unavailable(error);
    if (down !== undefined) {
      const { dependency, fault, detail } = down;
      request.log.error(
        { dependency, fault, ...errorFields(error) },
        "request refused: a dependency is unavailable",
      );
      request.log.debug(errorDetails(error), "request refused: a dependency is unavailable");
      reply.header("retry-after", String(retryAfterSeconds()));
      return sendProblem(request, reply, 503, {
        code: dependency === "database" ? "DATABASE_UNAVAILABLE" : "ARCHIVE_UNAVAILABLE",
        detail,
      });
    }
    // A refusal that says what to do (the translator is down, too many promotions at once) is not a
    // fault of the api: its message is for the caller, and it is logged as a warning.
    if (status >= 500 && status <= 599 && (error as { expose?: unknown }).expose === true) {
      // The kind of error from info up; its text, which can quote a document, at debug only (#400).
      request.log.warn(errorFields(error), "request refused");
      request.log.debug(errorDetails(error), "request refused");
      const retryAfter = (error as { retryAfterSeconds?: unknown }).retryAfterSeconds;
      if (typeof retryAfter === "number") reply.header("retry-after", String(retryAfter));
      const code = (error as { problemCode?: unknown }).problemCode;
      return sendProblem(request, reply, status, {
        detail: error.message,
        ...(typeof code === "string" ? { code } : {}),
      });
    }
    request.log.error(errorFields(error), "request failed");
    request.log.debug(errorDetails(error), "request failed");
    return sendProblem(request, reply, status >= 500 && status <= 599 ? status : 500, {
      detail: FAILED,
    });
  });
}
