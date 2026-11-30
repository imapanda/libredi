import type { ApiToken, Role } from "./session.tsx";

/**
 * A fake api for the tests: the routes the console calls, with tokens checked like the real
 * service does (401 unknown or revoked, 403 below the role). It answers through `fetch`.
 */
export function fakeApi() {
  const tokens = new Map<string, ApiToken>();
  const calls: string[] = [];
  let ready = true;
  let offline = false;
  let counter = 0;

  const add = (name: string, role: Role): string => {
    counter += 1;
    const id = `00000000000000${String(counter).padStart(2, "0")}`;
    tokens.set(`libredi_${id}_${"s".repeat(43)}`, {
      id,
      name,
      role,
      createdAt: "2026-11-01T10:00:00.000Z",
      expiresAt: null,
      revokedAt: null,
    });
    return `libredi_${id}_${"s".repeat(43)}`;
  };

  const json = (status: number, body?: unknown) =>
    new Response(body === undefined ? null : JSON.stringify(body), {
      status,
      headers: { "content-type": status >= 400 ? "application/problem+json" : "application/json" },
    });
  const problem = (status: number, title: string) =>
    json(status, { type: "about:blank", title, status });

  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input), "http://console.test");
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url.pathname}`);
    if (offline) throw new TypeError("Failed to fetch");
    const path = url.pathname.replace(/^\/api/, "");
    if (path === "/readyz") {
      return json(ready ? 200 : 503, {
        status: ready ? "ready" : "not_ready",
        service: "api",
        checks: { database: ready ? "ok" : "failed" },
      });
    }
    const header = new Headers(init?.headers).get("authorization") ?? "";
    const me = tokens.get(header.replace(/^Bearer /, ""));
    if (me === undefined || me.revokedAt !== null) return problem(401, "Unauthorized");
    if (path === "/auth/me") return json(200, me);
    if (me.role !== "admin") return problem(403, "Forbidden");
    if (path === "/tokens" && method === "GET") {
      return json(200, { items: [...tokens.values()] });
    }
    if (path === "/tokens" && method === "POST") {
      const body = JSON.parse(String(init?.body)) as { name: string; role: Role };
      const secret = add(body.name, body.role);
      return json(201, { token: tokens.get(secret), secret });
    }
    const revoke = /^\/tokens\/(\w+)$/.exec(path);
    if (revoke !== null && method === "DELETE") {
      for (const [secret, token] of tokens) {
        if (token.id === revoke[1])
          tokens.set(secret, { ...token, revokedAt: "2026-11-02T00:00:00.000Z" });
      }
      return json(204);
    }
    return problem(404, "Not Found");
  }) as typeof globalThis.fetch;

  return {
    fetch,
    calls,
    add,
    setOffline: (value: boolean) => {
      offline = value;
    },
    setReady: (value: boolean) => {
      ready = value;
    },
    revokeAll: () => {
      for (const [secret, token] of tokens)
        tokens.set(secret, { ...token, revokedAt: "2026-11-02T00:00:00.000Z" });
    },
  };
}
