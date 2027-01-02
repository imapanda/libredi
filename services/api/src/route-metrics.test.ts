import { instrumentServer, Registry, Tracer } from "@libredi/service-kit";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildApp } from "./app.ts";
import { InMemoryTokenRepository } from "./auth/repository.ts";
import { TokenService } from "./auth/service.ts";

const registry = new Registry();
const tokens = new TokenService(new InMemoryTokenRepository());
const app = buildApp({ tokens });
let base = "";
let authorization = "";

beforeAll(async () => {
  authorization = `Bearer ${(await tokens.create({ name: "erp", role: "operator" })).secret}`;
  // As service-kit runs it.
  instrumentServer(app.server, { registry, tracer: new Tracer() });
  base = await app.listen({ host: "127.0.0.1", port: 0 });
});
afterAll(() => app.close());

it("counts a request by the pattern of its route, and never by what a client sends", async () => {
  const id = "0190f4a0-0000-7000-8000-000000000001";
  for (const path of [`/messages/${id}`, "/nothing/here", "/messages?environment=test"]) {
    await (await fetch(`${base}${path}`, { headers: { authorization } })).arrayBuffer();
  }
  // Refused before its handler: by its token, by its body.
  await (await fetch(`${base}/messages/${id}`)).arrayBuffer();
  const body = { method: "POST", body: "{" };
  for (const type of ["application/json", "text/strange"]) {
    const headers = { authorization, "content-type": type };
    await (await fetch(`${base}/environments/test/partners`, { ...body, headers })).arrayBuffer();
  }
  const text = registry.render();
  expect(text).toContain('{method="GET",route="/messages/:id",status="404"} 1');
  expect(text).toContain('{method="GET",route="other",status="404"} 1');
  expect(text).toContain('{method="GET",route="/messages",status="200"} 1');
  expect(text).toContain('{method="GET",route="/messages/:id",status="401"} 1');
  expect(text).toMatch(
    /\{method="POST",route="\/environments\/:environment\/partners",status="4\d\d"\} \d/,
  );
  expect(text).not.toContain("strange");
  expect(text).not.toContain(id);
  expect(text).not.toContain("nothing");
});
