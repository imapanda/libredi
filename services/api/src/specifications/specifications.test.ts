import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.ts";
import { MemoryAuditLog } from "../audit/log.ts";
import { InMemoryTokenRepository } from "../auth/repository.ts";
import { TokenService } from "../auth/service.ts";
import { ConfigurationService } from "../configuration/service.ts";
import {
  InMemorySpecificationRepository,
  MAX_SAMPLE_BYTES,
  SpecificationService,
} from "./service.ts";

/** Text no answer but the read itself, no audit entry and no stored row may hold in clear. */
const SECRET_TEXT = "Fictitious Retail EDI guide v2\fPage 2: ORDERS D.96A, BGM 220, DTM 137";

async function setup() {
  const tokens = new TokenService(new InMemoryTokenRepository());
  const both = ["test", "production"] as const;
  const operator = (await tokens.create({ name: "ops", role: "operator", environments: both }))
    .secret;
  const viewer = (await tokens.create({ name: "reader", role: "viewer", environments: both }))
    .secret;
  const configuration = new ConfigurationService();
  const repository = new InMemorySpecificationRepository();
  const audit = new MemoryAuditLog();
  const app = buildApp({
    tokens,
    configuration,
    audit,
    specifications: new SpecificationService({ configuration, repository }),
  });
  const call = (
    method: "GET" | "POST" | "DELETE",
    url: string,
    payload?: object,
    token = operator,
  ) =>
    app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${token}` },
      ...(payload === undefined ? {} : { payload }),
    });
  return { app, configuration, repository, audit, call, viewer };
}

describe("a partner's specifications and samples, kept privately in test", () => {
  const apps: { close(): Promise<unknown> }[] = [];
  afterAll(async () => {
    for (const app of apps) await app.close();
  });

  it("keeps a specification as given, lists it without content, and reads it back", async () => {
    const { app, call, repository, audit } = await setup();
    apps.push(app);
    const created = await call("POST", "/environments/test/specifications", {
      name: "Retail guide v2",
      kind: "specification",
      content: SECRET_TEXT,
    });
    expect(created.statusCode).toBe(201);
    const spec = created.json();
    expect(spec).toMatchObject({
      environment: "test",
      name: "Retail guide v2",
      kind: "specification",
      partnerId: null,
    });
    expect(spec.size).toBe(Buffer.byteLength(SECRET_TEXT));
    expect(JSON.stringify(spec)).not.toContain("BGM 220");

    // As given, in the environment: the routes decide who reads it (#509 leaves the api no key).
    const kept = await repository.get("test", spec.id);
    expect(Buffer.from(kept?.content ?? []).toString("utf8")).toBe(SECRET_TEXT);
    expect(await repository.get("production", spec.id)).toBeUndefined();

    const listed = await call("GET", "/environments/test/specifications");
    expect(listed.json().items).toEqual([spec]);
    expect(listed.body).not.toContain("BGM 220");

    const read = await call("GET", `/environments/test/specifications/${spec.id}`);
    expect(read.statusCode).toBe(200);
    expect(read.json()).toEqual({ specification: spec, encoding: "text", content: SECRET_TEXT });

    // The audit log has what and how much, never the content.
    const entries = (await audit.list({ limit: 10 })).items;
    expect(entries.map((entry) => entry.action).sort()).toEqual([
      "specification.ingest",
      "specification.read",
    ]);
    expect(JSON.stringify(entries)).not.toContain("BGM 220");
    expect(entries[0]?.details).toMatchObject({ size: spec.size, sha256: spec.sha256 });
  });

  it("gives back a sample that is not UTF-8 in base64, with its exact bytes", async () => {
    const { app, call } = await setup();
    apps.push(app);
    const bytes = Buffer.from("UNB+UNOC:3+SENDER+RECIPIENT'NAD+BY+++Caf\xe9'", "latin1");
    const created = await call("POST", "/environments/test/specifications", {
      name: "orders-1.edi",
      kind: "sample",
      content: bytes.toString("base64"),
      encoding: "base64",
    });
    expect(created.statusCode).toBe(201);
    const read = (
      await call("GET", `/environments/test/specifications/${created.json().id}`)
    ).json();
    expect(read.encoding).toBe("base64");
    expect(Buffer.from(read.content, "base64").equals(bytes)).toBe(true);
  });

  it("answers the one kept for the same content, and refuses another content under its name", async () => {
    const { app, call } = await setup();
    apps.push(app);
    const body = { name: "Retail guide v2", kind: "specification", content: SECRET_TEXT };
    const first = await call("POST", "/environments/test/specifications", body);
    const again = await call("POST", "/environments/test/specifications", body);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(first.json());
    const other = await call("POST", "/environments/test/specifications", {
      ...body,
      content: "v3",
    });
    expect(other.statusCode).toBe(409);
    // A sample of the same name is another thing.
    const sample = await call("POST", "/environments/test/specifications", {
      ...body,
      kind: "sample",
    });
    expect(sample.statusCode).toBe(201);
  });

  it("deletes for good, and the audit log keeps what it was, not its content", async () => {
    const { app, call, repository, audit } = await setup();
    apps.push(app);
    const { id } = (
      await call("POST", "/environments/test/specifications", {
        name: "s",
        kind: "sample",
        content: SECRET_TEXT,
      })
    ).json();
    expect((await call("DELETE", `/environments/test/specifications/${id}`)).statusCode).toBe(204);
    expect(await repository.get("test", id)).toBeUndefined();
    expect((await call("GET", `/environments/test/specifications/${id}`)).statusCode).toBe(404);
    expect((await call("DELETE", `/environments/test/specifications/${id}`)).statusCode).toBe(404);
    expect((await call("GET", "/environments/test/specifications/not-an-id")).statusCode).toBe(404);
    const entries = (await audit.list({ limit: 10 })).items;
    const deleted = entries.find((entry) => entry.action === "specification.delete");
    expect(deleted).toMatchObject({ targetId: id, details: { name: "s", kind: "sample" } });
    expect(JSON.stringify(entries)).not.toContain("BGM 220");
  });

  it("refuses base64 that does not end on a whole group", async () => {
    const { app, call } = await setup();
    apps.push(app);
    const truncated = Buffer.from("UNB+UNOC:3'").toString("base64").slice(0, -1);
    const response = await call("POST", "/environments/test/specifications", {
      name: "s",
      kind: "sample",
      content: truncated,
      encoding: "base64",
    });
    expect(response.statusCode).toBe(422);
  });

  it("refuses production, an unknown partner, a file too large, and a viewer", async () => {
    const { app, call, viewer } = await setup();
    apps.push(app);
    const body = { name: "s", kind: "sample", content: "UNA" };
    expect((await call("POST", "/environments/production/specifications", body)).statusCode).toBe(
      409,
    );
    expect((await call("GET", "/environments/production/specifications")).statusCode).toBe(409);
    expect(
      (await call("POST", "/environments/test/specifications", { ...body, partnerId: "999" }))
        .statusCode,
    ).toBe(404);
    const large = Buffer.alloc(MAX_SAMPLE_BYTES + 1, 0x41).toString("base64");
    expect(
      (
        await call("POST", "/environments/test/specifications", {
          ...body,
          content: large,
          encoding: "base64",
        })
      ).statusCode,
    ).toBe(422);
    expect(
      (
        await call("POST", "/environments/test/specifications", {
          ...body,
          content: "not base64!",
          encoding: "base64",
        })
      ).statusCode,
    ).toBe(422);
    expect((await call("POST", "/environments/test/specifications", body, viewer)).statusCode).toBe(
      403,
    );
    expect(
      (await call("GET", "/environments/test/specifications", undefined, viewer)).statusCode,
    ).toBe(403);
  });

  it("files a specification under its partner, and lists by partner", async () => {
    const { app, call, configuration } = await setup();
    apps.push(app);
    const partner = await configuration.createPartner("test", { name: "Sample Retail" });
    const kept = await call("POST", "/environments/test/specifications", {
      name: "guide",
      kind: "specification",
      partnerId: partner.id,
      content: "text",
    });
    expect(kept.json().partnerId).toBe(partner.id);
    await call("POST", "/environments/test/specifications", {
      name: "other",
      kind: "sample",
      content: "x",
    });
    const mine = await call("GET", `/environments/test/specifications?partnerId=${partner.id}`);
    expect(mine.json().items.map((item: { name: string }) => item.name)).toEqual(["guide"]);
  });

  it("gives back a byte order mark with the text, as the file had it (review)", async () => {
    const configuration = new ConfigurationService();
    const service = new SpecificationService({ configuration });
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("UNA:+.? '")]);
    const { info } = await service.ingest("test", { name: "bom", kind: "sample", content: bytes });
    const read = await service.read("test", info.id);
    expect(read.encoding).toBe("text");
    expect(read.content.startsWith("﻿")).toBe(true);
    expect(Buffer.byteLength(read.content)).toBe(info.size);
  });

  it("refuses a text with a lone surrogate, which would be kept as another text (review)", async () => {
    const { app, call, repository } = await setup();
    apps.push(app);
    const response = await call("POST", "/environments/test/specifications", {
      name: "half",
      kind: "specification",
      content: "Page 1 \ud800 end",
    });
    expect(response.statusCode).toBe(422);
    expect(await repository.list("test")).toEqual([]);
  });

  it("gives a failure of the store as it is, not a lookup that hides it (review)", async () => {
    const configuration = new ConfigurationService();
    const repository = new InMemorySpecificationRepository();
    repository.insert = async () => {
      throw new Error("the database is down");
    };
    repository.find = async () => undefined;
    const service = new SpecificationService({ configuration, repository });
    await expect(
      service.ingest("test", { name: "s", kind: "sample", content: Buffer.from("UNA") }),
    ).rejects.toThrow("the database is down");
  });

  it("refuses the same content under a kept name for another partner, and says so (review)", async () => {
    const configuration = new ConfigurationService();
    const service = new SpecificationService({ configuration });
    const partner = await configuration.createPartner("test", { name: "Sample Retail" });
    await service.ingest("test", { name: "g", kind: "sample", content: Buffer.from("UNA") });
    await expect(
      service.ingest("test", {
        name: "g",
        kind: "sample",
        partnerId: partner.id,
        content: Buffer.from("UNA"),
      }),
    ).rejects.toThrow(/already kept for another partner/);
  });

  it("keeps a copy of the content: what the caller does with its bytes afterwards changes nothing", async () => {
    const configuration = new ConfigurationService();
    const repository = new InMemorySpecificationRepository();
    const service = new SpecificationService({ configuration, repository });
    const bytes = new TextEncoder().encode("UNA:+.? 'UNB+UNOC:3'");
    const { info } = await service.ingest("test", { name: "s", kind: "sample", content: bytes });
    bytes.fill(0);
    expect((await service.read("test", info.id)).content).toBe("UNA:+.? 'UNB+UNOC:3'");
  });
});
