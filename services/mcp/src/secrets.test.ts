import { openapi } from "@libredi/contracts/openapi";
import { describe, expect, it } from "vitest";
import { TOOL_OPERATIONS } from "./permissions.ts";

/*
 * What docs/threat-model.md says of the secrets and the assistants (#674): a secret of an endpoint
 * and a token are entered by a person, in the console or with the command line.
 */

interface Operation {
  readonly operationId?: string;
}

/** What a tool may read of them: names, dates and who made them. No answer of the api has a value. */
const NAMES_ONLY = new Set(["listEndpointSecrets", "listTokens"]);

/** The operations of the api on secrets and tokens, with their method. */
function onSecrets(): Map<string, string> {
  const { paths } = openapi as unknown as { paths: Record<string, Record<string, Operation>> };
  const secret = /secret|credential|sealing|token/i;
  const found = new Map<string, string>();
  for (const [path, item] of Object.entries(paths)) {
    for (const [method, { operationId }] of Object.entries(item)) {
      // Who the caller is: the name, the role and the environments of its own token.
      if (operationId === undefined || operationId === "getCurrentToken") continue;
      if (secret.test(path) || secret.test(operationId)) found.set(operationId, method);
    }
  }
  return found;
}

describe("the secrets and the tools", () => {
  it("has no tool that takes or changes a secret of an endpoint, or a token", () => {
    const secrets = onSecrets();
    expect([...secrets.keys()]).toEqual(
      expect.arrayContaining(["listEndpointSecrets", "setEndpointSecret", "createToken"]),
    );
    const declared: readonly string[] = Object.values(TOOL_OPERATIONS).flat();
    expect(
      declared.filter((id) => secrets.has(id) && !NAMES_ONLY.has(id)),
      "no secret or token goes through an assistant: a person enters it",
    ).toEqual([]);
  });

  it("reads only the names of the others", () => {
    const secrets = onSecrets();
    for (const id of NAMES_ONLY) expect(secrets.get(id), id).toBe("get");
  });
});
