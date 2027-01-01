import { createApiClient } from "@libredi/api-client";
import { afterAll, beforeAll, expect, it } from "vitest";
import { onboard } from "./onboarding.ts";
import { startInstance, type TestInstance } from "./testing.ts";

/*
 * A partner put in place through the tools alone, up to a flow a person promotes, against the api
 * in memory. Its messages are not processed here: e2e/assistant.sh runs the same calls against a
 * stack, which fails the first drafts and delivers the files.
 */

let instance: TestInstance;
beforeAll(async () => {
  instance = await startInstance();
});
afterAll(async () => instance?.close());

it("puts a partner in place through the tools, and leaves the promotion to a person", async () => {
  const { api } = instance;
  const both = ["test", "production"] as const;
  const steps: string[] = [];
  const { flowId } = await onboard({
    assistant: await instance.connect(await api.assistantToken("admin")),
    checker: await instance.connect(await api.assistantToken("admin", both)),
    person: createApiClient({ baseUrl: api.base, token: await api.token("admin", both) }),
    processed: false,
    log: (step) => steps.push(step),
  });
  expect(flowId).toBeTruthy();
  expect(steps.length).toBeGreaterThan(8);
}, 60_000);
