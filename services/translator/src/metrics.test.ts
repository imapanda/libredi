import { Registry } from "@libredi/service-kit";
import { describe, expect, it } from "vitest";
import { createApp, createServer, ROUTES } from "./server.ts";
import { json, memoryArchive, testConfig } from "./testing.ts";

const one = (expression: string) => ({ fields: { a: { expression } } });

describe("the metrics of the translator", () => {
  it("say what its workers do, how long documents wait and take, and which limits they reach", async () => {
    const registry = new Registry();
    const archive = memoryArchive();
    const app = createApp(testConfig({ poolSize: 1, timeoutMs: 500 }), archive, registry);
    const server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const { sha256 } = await archive.put(new TextEncoder().encode("{}"));
    const run = async (expression: string) => {
      const response = await fetch(`http://127.0.0.1:${port}/v1/mappings/run`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: json({ mapping: one(expression), input: { sha256 } }),
      });
      return response.status;
    };
    try {
      expect(await run("1")).toBe(200);
      expect(registry.render()).toMatch(/^libredi_translator_workers\{state="idle"\} 1$/m);
      // A step that nothing interrupts: the worker is stopped from outside.
      expect(await run(`$match("${"a".repeat(40)}!", /(a+)+$/)`)).toBe(422);
      expect(await run('$pad("", 200000)')).toBe(422);
      const text = registry.render();
      const value = (line: string) =>
        text
          .split("\n")
          .find((found) => found.startsWith(`${line} `))
          ?.split(" ")
          .at(-1);
      expect(value("libredi_translator_workers_max")).toBe("1");
      expect(value("libredi_translator_documents_waiting")).toBe("0");
      expect(value("libredi_translator_wait_seconds_count")).toBe("3");
      expect(value("libredi_translator_run_seconds_count")).toBe("3");
      expect(value('libredi_translator_limits_reached_total{limit="timeoutMs"}')).toBe("1");
      expect(value('libredi_translator_limits_reached_total{limit="maxPadLength"}')).toBe("1");
      expect(value('libredi_translator_limits_reached_total{limit="memoryMb"}')).toBe("0");
      expect(value('libredi_translator_workers_ended_total{reason="time"}')).toBe("1");
      expect(value('libredi_translator_workers_ended_total{reason="failed"}')).toBe("0");
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      await app.close();
    }
    expect(registry.render()).toMatch(/workers_ended_total\{reason="closed"\} 1$/m);
  });

  it("name the routes the service answers, and no other", () => {
    expect(ROUTES).toEqual(["/v1/mappings/run", "/readyz"]);
  });
});
