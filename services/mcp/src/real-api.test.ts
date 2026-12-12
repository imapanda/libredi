import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
// The api itself, from its sources: what the MCP server meets in a deployment.
import { buildApp } from "../../api/src/app.ts";
import { InMemoryTokenRepository } from "../../api/src/auth/repository.ts";
import { TokenService } from "../../api/src/auth/service.ts";
import { createMcpHttpServer, REFUSALS_PER_MINUTE } from "./http.ts";

/*
 * A flood of made-up tokens through the MCP server, against the real api and its limit per
 * address: the users of the same office, and the clients elsewhere, are served all along.
 */
describe("the MCP server in front of the api", () => {
  it("keeps serving the users of an address flooded with made-up tokens, and everyone else", async () => {
    const tokens = new TokenService(new InMemoryTokenRepository());
    const office = (await tokens.create({ name: "office", role: "viewer" })).secret;
    const elsewhere = (await tokens.create({ name: "elsewhere", role: "viewer" })).secret;
    // The api counts 2 x 20 requests a minute per address: the flood would use it up alone.
    const api = buildApp({ tokens, limits: { requestsPerMinute: 2 * REFUSALS_PER_MINUTE } });
    await api.listen({ port: 0, host: "127.0.0.1" });
    const apiUrl = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
    const mcp = createMcpHttpServer({ service: "mcp", apiUrl });
    await new Promise<void>((resolve) => mcp.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(mcp.address() as AddressInfo).port}/`;
    const post = (token: string, from: string) =>
      fetch(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "x-forwarded-for": from,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }).then((answer) => answer.status);
    try {
      expect(await post(office, "203.0.113.7")).toBe(200);
      const flood = await Promise.all(
        Array.from({ length: 5 * REFUSALS_PER_MINUTE }, (_, n) =>
          post(`libredi_${String(n).padStart(16, "0")}_${"x".repeat(43)}`, "203.0.113.7"),
        ),
      );
      expect(flood.filter((status) => status === 401)).toHaveLength(REFUSALS_PER_MINUTE);
      expect(flood.every((status) => status === 401 || status === 429)).toBe(true);
      // The office's user, known to the MCP server, and a client elsewhere: served.
      expect(await post(office, "203.0.113.7")).toBe(200);
      expect(await post(elsewhere, "198.51.100.9")).toBe(200);
    } finally {
      await new Promise<void>((resolve) => {
        mcp.close(() => resolve());
        mcp.closeAllConnections();
      });
      await api.close();
    }
  });
});
