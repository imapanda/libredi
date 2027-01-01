import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { baseline, snapshot } from "./baseline.ts";
import { compareOpenApi } from "./openapi.ts";

/*
 * Breaks planted in the contract of the api of the last release, one of each kind, against the same
 * document. Not in the one of this checkout: a change of the api would then fail here too.
 */

// biome-ignore lint/suspicious/noExplicitAny: a document edited in place by each test
type Document = any;
const release = snapshot(baseline.release, baseline.commit);
const text = release.text("contracts/openapi/api.yaml");
release.remove();
const document = (): Document => parse(text);

/** What the comparison lists once `change` has edited the document. */
function after(change: (document: Document) => void): string[] {
  const changed = document();
  change(changed);
  return compareOpenApi(document(), changed, "api");
}
const messages = (d: Document) => d.paths["/messages"];
const parameter = (operation: Document, name: string) =>
  operation.parameters.find((one: Document) => one.name === name);

describe("a change of the contract of the api", () => {
  it.each<[string, (d: Document) => void, string[]]>([
    [
      "a removed operation",
      (d) => {
        delete d.paths["/auth/me"];
      },
      ["api: GET /auth/me: is removed"],
    ],
    [
      "an operation at another address",
      (d) => {
        d.paths["/auth/self"] = d.paths["/auth/me"];
        delete d.paths["/auth/me"];
      },
      ["api: GET /auth/me: is removed"],
    ],
    [
      "another operationId, the name of the method in the generated clients",
      (d) => {
        messages(d).get.operationId = "getMessages";
      },
      ["api: GET /messages: operationId listMessages becomes getMessages"],
    ],
    [
      "a renamed parameter",
      (d) => {
        parameter(messages(d).get, "q").name = "text";
      },
      ["api: GET /messages: query parameter q: is removed"],
    ],
    [
      "a parameter that becomes required",
      (d) => {
        parameter(messages(d).get, "state").required = true;
      },
      ["api: GET /messages: query parameter state: is now required"],
    ],
    [
      "a new parameter that is required",
      (d) => {
        messages(d).get.parameters.push({ name: "region", in: "query", required: true });
      },
      ["api: GET /messages: query parameter region: is added and required"],
    ],
    [
      "a value of a parameter that is gone",
      (d) => {
        parameter(messages(d).get, "state").schema.enum.shift();
      },
      ['api: GET /messages: query parameter state: the value "received" is no longer accepted'],
    ],
    [
      "a shorter parameter",
      (d) => {
        parameter(messages(d).get, "q").schema.maxLength = 10;
      },
      ["api: GET /messages: query parameter q: maxLength 200 becomes 10"],
    ],
    [
      "a field of a request that becomes required",
      (d) => {
        const schema = d.components.schemas.NewApiToken;
        schema.required = [...schema.required, "expiresInDays"];
      },
      ["api: request NewApiToken.expiresInDays: is now required"],
    ],
    [
      "a field of a request that is gone",
      (d) => {
        delete d.components.schemas.NewApiToken.properties.expiresInDays;
      },
      ["api: request NewApiToken.expiresInDays: is no longer accepted"],
    ],
    [
      "a field of an answer that is gone",
      (d) => {
        const schema = d.components.schemas.Message;
        delete schema.properties.fileName;
        schema.required = schema.required.filter((name: string) => name !== "fileName");
      },
      ["api: response Message.fileName: is no longer given"],
    ],
    [
      "a field of an answer that becomes optional",
      (d) => {
        const schema = d.components.schemas.Message;
        schema.required = schema.required.filter((name: string) => name !== "state");
      },
      ["api: response Message.state: may now be missing"],
    ],
    [
      "a field of an answer that may now be null",
      (d) => {
        d.components.schemas.Message.properties.size.type = ["integer", "null"];
      },
      ["api: response Message.size: type integer becomes null or integer"],
    ],
    [
      "a path parameter of another type, under another name",
      (d) => {
        const item = d.paths["/messages/{id}"];
        d.paths["/messages/{number}"] = item;
        delete d.paths["/messages/{id}"];
        Object.assign(parameter(item.get, "id"), { name: "number", schema: { type: "integer" } });
      },
      ["api: GET /messages/{id}: path parameter id: type string becomes integer"],
    ],
    [
      "a list written in another way",
      (d) => {
        parameter(messages(d).get, "state").explode = false;
      },
      ["api: GET /messages: query parameter state: style or explode changes"],
    ],
    [
      "another way to send the token",
      (d) => {
        d.components.securitySchemes.bearerToken = { type: "apiKey", in: "header", name: "X-Key" };
      },
      ["api: authentication bearerToken: http bearer - - becomes apiKey - header X-Key"],
    ],
    [
      "a status that is gone",
      (d) => {
        delete messages(d).post.responses["201"];
      },
      ["api: POST /messages: response 201: is removed"],
    ],
    [
      "another media type",
      (d) => {
        const { content } = messages(d).get.responses["200"];
        content["application/x-ndjson"] = content["application/json"];
        delete content["application/json"];
      },
      ["api: GET /messages: response 200: application/json is removed"],
    ],
    [
      "a body that becomes required",
      (d) => {
        messages(d).get.requestBody = { required: true };
      },
      ["api: GET /messages: request body: is now required"],
    ],
    [
      "a higher role",
      (d) => {
        messages(d).get["x-libredi-role"] = "admin";
      },
      ["api: GET /messages: x-libredi-role viewer becomes admin"],
    ],
    [
      "a higher role in production",
      (d) => {
        d.paths["/messages"].get["x-libredi-production-role"] = "operator";
      },
      ["api: GET /messages: x-libredi-production-role viewer becomes operator"],
    ],
    [
      "an environment that the token must have besides",
      (d) => {
        messages(d).get["x-libredi-environments"] = ["production"];
      },
      ["api: GET /messages: now needs a token of the environment production"],
    ],
    [
      "an operation that asks for a token",
      (d) => {
        delete d.paths["/healthz"].get.security;
      },
      ["api: GET /healthz: authentication none becomes bearerToken"],
    ],
  ])("%s", (_, change, expected) => {
    expect(after(change)).toEqual(expected);
  });

  it.each<[string, (d: Document) => void]>([
    ["nothing", () => {}],
    [
      "a new operation",
      (d) => {
        d.paths["/regions"] = { get: { operationId: "listRegions", responses: {} } };
      },
    ],
    [
      "a new optional parameter",
      (d) => {
        messages(d).get.parameters.push({ name: "region", in: "query", schema: {} });
      },
    ],
    [
      "a new field of an answer, and a new value of an enumeration in one",
      (d) => {
        const schema = d.components.schemas.Message;
        schema.properties.region = { type: "string" };
        schema.required.push("region");
        schema.properties.state.enum?.push("archived");
      },
    ],
    [
      "another name of a path parameter",
      (d) => {
        d.paths["/messages/{messageId}"] = d.paths["/messages/{id}"];
        parameter(d.paths["/messages/{messageId}"].get, "id").name = "messageId";
        delete d.paths["/messages/{id}"];
      },
    ],
    [
      "another case of a header",
      (d) => {
        const { post } = d.paths["/environments/{environment}/messages/{id}/replay"];
        parameter(post, "Idempotency-Key").name = "idempotency-key";
      },
    ],
    [
      "a lower role",
      (d) => {
        d.paths["/tokens"].get["x-libredi-role"] = "viewer";
      },
    ],
  ])("lets through %s", (_, change) => {
    expect(after(change)).toEqual([]);
  });
});
