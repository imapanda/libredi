import { readFileSync } from "node:fs";
import type { z } from "zod";
import { EndpointTestResult } from "../schemas.ts";

export type EndpointTestAnswer = z.output<typeof EndpointTestResult>;

/** Kinds the connectors can test; AS2 is not reached from them. */
export const TESTABLE_KINDS = [
  "sftp-remote",
  "ftp-remote",
  "local-folder",
  "http-webhook",
  "mailbox",
  "sftp-folder",
] as const;
export type TestableKind = (typeof TESTABLE_KINDS)[number];

/** The connectors could not run the test: not configured, unreachable, late or confused (503). */
export class EndpointTestUnavailable extends Error {
  override readonly name = "EndpointTestUnavailable";
  readonly statusCode = 503;
  /** The connectors run as many tests as they can (their `OVERLOADED`): seconds until the next. */
  readonly retryAfterSeconds: number | undefined;

  constructor(message: string, retryAfterSeconds?: number) {
    super(message);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * The connectors refused the endpoint as it is configured (their 400, our 422): its settings do not
 * fit its kind, or it names a secret the connectors may not read for a test (a variable neither
 * their endpoints use nor with an allowed prefix, a file outside their allowed folders).
 */
export class EndpointTestRefused extends Error {
  override readonly name = "EndpointTestRefused";
  readonly statusCode = 422;
}

export interface EndpointTester {
  test(input: {
    /** The endpoint tested: the connectors open its stored secrets (#397), and no other's. */
    readonly endpointId: string;
    /** Its name and environment: what the connectors know the users of the SFTP gateway by. */
    readonly name: string;
    readonly environment: string;
    readonly kind: TestableKind;
    readonly settings: Readonly<Record<string, unknown>>;
    readonly write: boolean;
  }): Promise<EndpointTestAnswer>;
}

/** No connectors configured: every test answers 503, saying what to set. */
export class UnconfiguredEndpointTester implements EndpointTester {
  async test(): Promise<EndpointTestAnswer> {
    throw new EndpointTestUnavailable(
      "Connection tests are not configured: set CONNECTORS_API_SECRET or CONNECTORS_API_SECRET_FILE for the api and the connectors.",
    );
  }
}

/** The connectors take at most 10 seconds; the api waits a little longer. */
export const TEST_TIMEOUT_MS = 12_000;

/**
 * The connectors' `testEndpoint` (contracts/openapi/connectors.yaml), with the deployment's shared
 * service secret. The answer is checked against the contract before it is passed on; the secret is
 * never logged or returned, and the connectors' own errors are not quoted.
 */
export class HttpEndpointTester implements EndpointTester {
  readonly #url: string;
  readonly #secret: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(options: {
    url: string;
    secret: string;
    fetch?: typeof fetch;
    timeoutMs?: number;
  }) {
    this.#url = new URL("/v1/endpoints/test", options.url).toString();
    this.#secret = options.secret;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#timeoutMs = options.timeoutMs ?? TEST_TIMEOUT_MS;
  }

  async test(input: Parameters<EndpointTester["test"]>[0]): Promise<EndpointTestAnswer> {
    let response: Response;
    try {
      response = await this.#fetch(this.#url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.#secret}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          endpointId: input.endpointId,
          kind: input.kind,
          write: input.write,
          // The settings of an account of the gateway (a size limit) are the api's own. The name goes
          // with that kind only: connectors of an earlier version refuse a field they do not know.
          ...(input.kind === "sftp-folder"
            ? { settings: {}, name: input.name, environment: input.environment }
            : { settings: input.settings }),
        }),
        signal: AbortSignal.timeout(this.#timeoutMs),
        redirect: "error",
      });
    } catch (error) {
      const late = error instanceof DOMException && error.name === "TimeoutError";
      throw new EndpointTestUnavailable(
        late
          ? `The connectors did not answer within ${this.#timeoutMs / 1000} seconds.`
          : "The connectors cannot be reached.",
      );
    }
    if (response.status === 400) {
      await response.body?.cancel();
      throw new EndpointTestRefused(
        "The connectors cannot test this endpoint as it is configured: check its settings, and that each secret it names is a variable or a file the connectors may read (one their endpoint with this id uses, at that endpoint's own destination, or else a variable with a prefix of connectionTest.allowedEnvPrefixes or a file under connectionTest.allowedDirs), or a stored secret of an endpoint their configuration has, with the same destination.",
      );
    }
    if (response.status === 401) {
      await response.body?.cancel();
      throw new EndpointTestUnavailable(
        "The connectors refused the api's service secret: CONNECTORS_API_SECRET must be the same in both.",
      );
    }
    const retryAfter = response.headers.get("retry-after") ?? "";
    if (response.status === 503 && /^[1-9]\d?$/.test(retryAfter)) {
      await response.body?.cancel();
      throw new EndpointTestUnavailable(
        `The connectors run as many connection tests as they can at once. Retry in ${retryAfter} seconds.`,
        Number(retryAfter),
      );
    }
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new EndpointTestUnavailable(`The connectors answered ${response.status}.`);
    }
    const parsed = EndpointTestResult.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success) {
      throw new EndpointTestUnavailable("The connectors answered something unexpected.");
    }
    return parsed.data;
  }
}

/**
 * The tester of the deployment: the shared secret from CONNECTORS_API_SECRET or the file named by
 * CONNECTORS_API_SECRET_FILE (as the connectors read it), the connectors at LIBREDI_CONNECTORS_URL.
 * Without a secret, tests answer 503.
 */
export function endpointTesterFromEnv(env: NodeJS.ProcessEnv): EndpointTester {
  let secret = env["CONNECTORS_API_SECRET"] ?? "";
  const file = env["CONNECTORS_API_SECRET_FILE"] ?? "";
  if (secret === "" && file !== "") {
    try {
      secret = readFileSync(file, "utf8").trim();
    } catch {
      throw new Error("CONNECTORS_API_SECRET_FILE cannot be read.");
    }
  }
  if (secret === "") return new UnconfiguredEndpointTester();
  return new HttpEndpointTester({
    url: env["LIBREDI_CONNECTORS_URL"] || "http://connectors:8080",
    secret,
  });
}
