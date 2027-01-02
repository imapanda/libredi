import { STATUS_CODES } from "node:http";
import { errorDetails, errorFields } from "@libredi/service-kit";
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ZodError } from "zod";
import type { Problem, ValidationIssue } from "./schemas.ts";
import { retryAfterSeconds, unavailable } from "./unavailable.ts";

export const PROBLEM_TYPE = "application/problem+json; charset=utf-8";

type Location = ValidationIssue["location"];
const LOCATIONS: readonly Location[] = ["body", "querystring", "params", "headers"];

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
  fields: Partial<Pick<Problem, "detail" | "code" | "errors" | "promotion">> = {},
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
  return error.issues.map((issue) => ({
    location,
    ...(issue.path.length > 0 ? { path: pointer(issue.path) } : {}),
    message: issue.message,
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
    const status = error.statusCode ?? 500;
    if (status >= 400 && status < 500) {
      return sendProblem(request, reply, status, {
        detail: error.message,
        // The limit per client address (@fastify/rate-limit), which has set Retry-After.
        ...(status === 429 ? { code: "RATE_LIMITED" } : {}),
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
      detail: "The server could not process the request. Quote the request id to report it.",
    });
  });
}
