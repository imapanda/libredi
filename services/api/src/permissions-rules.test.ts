import { openapi } from "@libredi/contracts/openapi";
import { describe, expect, it } from "vitest";
import { buildApp } from "./app.ts";
import { InMemoryTokenRepository } from "./auth/repository.ts";
import { TokenService } from "./auth/service.ts";
import { IntakeService } from "./messages/intake.ts";
import type { EndpointDirectory } from "./messages/ports.ts";

/*
 * The rules of docs/permissions.md that the 403 sweep of contract.test.ts does not reach, as it
 * sends no body and names no record (#149): a role needed in production only, an environment
 * named in the body, and a record read by id in another environment. Each operation of the
 * contract that declares such a rule is run here; one without a request below fails the test.
 */

const METHODS = ["get", "post", "put", "patch", "delete"] as const;

interface Operation {
  readonly operationId: string;
  readonly "x-libredi-role-in-production"?: string;
  readonly "x-libredi-environment-scope"?: string;
  readonly requestBody?: { content?: Record<string, { schema?: { $ref?: string } }> };
}

const contract = openapi as unknown as {
  paths: Record<string, Partial<Record<(typeof METHODS)[number], Operation>>>;
  components: { schemas: Record<string, { properties?: Record<string, unknown> }> };
};

const OPERATIONS = Object.entries(contract.paths).flatMap(([path, item]) =>
  METHODS.flatMap((method) => {
    const operation = item[method];
    return operation === undefined ? [] : [{ method: method.toUpperCase(), path, operation }];
  }),
);

/** Whether the body of an operation names an environment. */
const bodyNamesEnvironment = (operation: Operation) => {
  const ref = operation.requestBody?.content?.["application/json"]?.schema?.$ref;
  const schema =
    ref === undefined ? undefined : contract.components.schemas[ref.split("/").at(-1) ?? ""];
  return schema?.properties?.["environment"] !== undefined;
};

/** A valid body for each operation run below, by operationId. */
const BODIES: Readonly<Record<string, (environment: string) => object>> = {
  replayMessage: () => ({ mappings: [{ mappingId: "1", version: 1 }] }),
  replayMessages: () => ({ messageIds: ["0190a0b0-0000-7000-8000-000000000001"] }),
  acknowledgeAlertIncident: () => ({}),
  resendAcknowledgement: () => ({}),
  receiveArchivedMessage: (environment) => ({
    environment,
    archiveSha256: "a".repeat(64),
    size: 1,
    receivedAt: "2026-12-12T00:00:00.000Z",
    idempotencyKey: `rules-${environment}`,
  }),
};

/** The partner p1 of each environment: a file sent to the api names its partner (#480). */
const PARTNERS: EndpointDirectory = {
  endpoint: async () => undefined,
  partner: async (_environment, id) => (id === "p1" ? { active: true } : undefined),
};

async function setup() {
  const tokens = new TokenService(new InMemoryTokenRepository());
  const token = async (
    role: "viewer" | "operator" | "admin",
    environments: ("test" | "production")[],
  ) => (await tokens.create({ name: `${role} ${environments}`, role, environments })).secret;
  const app = buildApp({ tokens, intake: new IntakeService({ endpoints: PARTNERS }) });
  const call = (secret: string, method: string, url: string, payload?: object) =>
    app.inject({
      method: method as "GET",
      url,
      // A replay needs an idempotency key: the request must pass its checks to reach the role's.
      headers: { authorization: `Bearer ${secret}`, "idempotency-key": "permissions-rules" },
      ...(payload === undefined ? {} : { payload }),
    });
  return { token, call, app };
}

describe("the rules of the permission matrix the 403 sweep cannot reach (#149)", () => {
  const inProduction = OPERATIONS.filter(
    ({ operation }) => operation["x-libredi-role-in-production"],
  );
  it.each(inProduction)(
    "$method $path needs its role in production",
    async ({ method, path, operation }) => {
      const body = BODIES[operation.operationId];
      expect(body, `a request for ${operation.operationId} in BODIES`).toBeDefined();
      const { token, call } = await setup();
      // An incident is named by its 64 hex digits: anything else stops at the schema, before the role.
      const url = (environment: string) =>
        path
          .replace("{environment}", environment)
          .replace("{incident}", "a".repeat(64))
          .replace("{sha256}", "a".repeat(64))
          // A message is named by a UUID: anything else is not found without a query (#469).
          .replace("{id}", "0190a0b0-0000-7000-8000-000000000001")
          .replace(/\{\w+\}/g, "x");
      const needed = operation["x-libredi-role-in-production"] as "admin";
      const below = await token("operator", ["production"]);
      const refused = await call(below, method, url("production"), body?.("production"));
      expect(refused.statusCode, `an operator in production on ${path}`).toBe(403);
      const allowed = await call(
        await token(needed, ["production"]),
        method,
        url("production"),
        body?.("production"),
      );
      // Past the role's check: refused for what the request names (none here exists), never
      // for the role, nor failing.
      expect(allowed.statusCode, `an ${needed} in production on ${path}`).not.toBe(403);
      expect(allowed.statusCode, `an ${needed} in production on ${path}`).toBeLessThan(500);
      // In test, the operator may.
      const inTest = await call(
        await token("operator", ["test"]),
        method,
        url("test"),
        body?.("test"),
      );
      expect(inTest.statusCode, `an operator in test on ${path}`).not.toBe(403);
      expect(inTest.statusCode, `an operator in test on ${path}`).toBeLessThan(500);
    },
  );

  const inBody = OPERATIONS.filter(({ operation }) => bodyNamesEnvironment(operation));
  it("checks at least the intake by reference", () => {
    expect(inBody.map(({ operation }) => operation.operationId)).toContain(
      "receiveArchivedMessage",
    );
  });
  it.each(inBody)(
    "$method $path refuses an environment of its body the token does not have",
    async ({ method, path, operation }) => {
      const body = BODIES[operation.operationId];
      expect(body, `a request for ${operation.operationId} in BODIES`).toBeDefined();
      const { token, call } = await setup();
      const testOnly = await token("admin", ["test"]);
      const refused = await call(testOnly, method, path, body?.("production"));
      expect(refused.statusCode).toBe(403);
      expect(refused.json().detail).toMatch(/production/);
      expect((await call(testOnly, method, path, body?.("test"))).statusCode).not.toBe(403);
    },
  );

  const byId = OPERATIONS.filter(({ operation }) =>
    operation["x-libredi-environment-scope"]?.startsWith("The message's"),
  );
  it("checks every read of a message by its id", () => {
    expect(byId.length).toBeGreaterThanOrEqual(4);
  });
  // The files of a message need a document, which the worker writes: messages/history.test.ts
  // shows that route both ways. Here, the routes a received message answers.
  it.each(byId.filter(({ path }) => !path.includes("{sha256}")))(
    "$method $path hides a message of another environment",
    async ({ method, path }) => {
      const { token, app, call } = await setup();
      const sent = await app.inject({
        method: "POST",
        url: "/messages?environment=production&fileName=order.edi&partnerId=p1",
        headers: {
          // In production, only an administrator sends a file as a partner (#480).
          authorization: `Bearer ${await token("admin", ["production"])}`,
          "content-type": "application/octet-stream",
        },
        payload: Buffer.from("UNA:+.? 'UNB+UNOC:3+A+B+261212:0100+1'"),
      });
      expect(sent.statusCode).toBe(201);
      const message = sent.json();
      const url = path.replace("{id}", message.id).replace("{sha256}", message.fileSha256);
      const hidden = await call(await token("viewer", ["test"]), method, url);
      expect(hidden.statusCode, `a viewer of test on ${url}`).toBe(404);
      const hiddenDetail = hidden.json().detail;
      // A viewer of production gets past the check of the environment (whatever comes next).
      const seen = await call(await token("viewer", ["production"]), method, url);
      expect(
        seen.statusCode === 404 && seen.json().detail === hiddenDetail,
        `a viewer of production on ${url}: ${seen.statusCode} ${seen.body.slice(0, 120)}`,
      ).toBe(false);
    },
  );
});
