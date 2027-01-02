import { createApiClient } from "@libredi/api-client";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { type Caller, onboard } from "./onboarding.ts";

/*
 * The onboarding of onboarding.ts against a running stack (e2e/assistant.sh): MCP_URL and API_URL
 * say where it is, and LIBREDI_ADMIN_TOKEN is the person's, who gives the assistant its tokens.
 */

const needed = (name: string): string => {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} is needed`);
  return value;
};

const baseUrl = needed("API_URL");
// The bootstrap token is revoked once an administrator of both environments is created with it: the
// person's own token comes first.
const administrator = await createApiClient({
  baseUrl,
  token: needed("LIBREDI_ADMIN_TOKEN"),
}).createToken({
  body: {
    name: "the person",
    role: "admin",
    environments: ["test", "production"],
    expiresInDays: 1,
  },
});
const person = createApiClient({ baseUrl, token: administrator.secret });
const clients: Client[] = [];

async function connect(environments: ["test"] | ["test", "production"]): Promise<Caller> {
  const { secret } = await person.createToken({
    body: {
      name: `assistant of ${environments.join(" and ")}`,
      role: "admin",
      environments,
      assistant: true,
      expiresInDays: 1,
    },
  });
  const client = new Client({ name: "libredi-e2e", version: "1.0.0" });
  clients.push(client);
  await client.connect(
    new StreamableHTTPClientTransport(new URL(needed("MCP_URL")), {
      requestInit: { headers: { authorization: `Bearer ${secret}` } },
    }),
  );
  return {
    async call(name, args = {}) {
      const answer = await client.callTool({ name, arguments: args });
      const parts = answer.content as { text: string }[];
      return { text: parts.map((part) => part.text).join("\n"), isError: answer.isError === true };
    },
  };
}

try {
  const { flowId } = await onboard({
    assistant: await connect(["test"]),
    checker: await connect(["test", "production"]),
    person,
    processed: true,
    log: (step) => process.stdout.write(`- ${step}\n`),
  });
  process.stdout.write(
    `OK: the partner is in place through the tools alone, and a person promoted flow ${flowId}.\n`,
  );
} finally {
  for (const client of clients) await client.close();
}
