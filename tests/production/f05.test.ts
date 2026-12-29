import { it, expect } from "vitest";
import { contract, openFixture } from "./http";
import { createF05Module } from "../../src/server/prod/routes/f05_route";
import { PreviewPool } from "../../core/live/process_adapter";
import { DefaultLiveSandboxAdapter } from "../../core/live/live_sandboxed_preview_hot_reload_adapter";
import { LiveSandboxCreateSchema } from "../../core/live/live_sandboxed_preview_hot_reload_schema";
import { createServer } from "node:net";
import { once } from "node:events";
const input = {
  appId: "studio",
  previewPort: 49122,
  hotReloadHash: "initial-checksum",
  rules: [
    {
      id: "reload",
      effect: "allow",
      target: "hot_reload",
      pattern: "localhost:49122",
    },
  ],
};
contract((db) => createF05Module(db), input, { ...input, appId: "admin" });
it("binds to loopback, enforces origin, updates the file and stops on demand", async () => {
  const f = await openFixture((db) => createF05Module(db), ":memory:");
  try {
    expect(
      (
        await f.call("POST", "", {
          ...input,
          rules: [{ ...input.rules[0], pattern: "other" }],
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await f.call("POST", "", {
          ...input,
          rules: [{ ...input.rules[0], dependsOn: ["reload"] }],
        })
      ).status,
    ).toBe(400);
    const { record } = await (await f.call("POST", "", input)).json();
    const path = "/" + record.id;
    const body = { expectedVersion: 1, source: "<h1>Start</h1>" };
    expect((await f.call("POST", path + "/start", body, f.peer)).status).toBe(
      404,
    );
    const { url } = await (await f.call("POST", path + "/start", body)).json();
    expect(new URL(url).hostname).toBe("127.0.0.1");
    expect(
      (await fetch(url, { headers: { origin: "https://denied.invalid" } }))
        .status,
    ).toBe(403);
    const page = await fetch(url);
    expect(page.headers.get("Content-Security-Policy")).toContain(
      "default-src 'none'",
    );
    expect(await page.text()).toContain("EventSource");
    expect((await f.call("POST", path + "/reload", body)).status).toBe(409);
    const reload = await f.call("POST", path + "/reload", {
      expectedVersion: 2,
      source: "<h1>After</h1>",
    });
    expect(reload.status).toBe(200);
    const events = await fetch(url + "/changes");
    const reader = events.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain(
      "After",
    );
    await reader.cancel();
    expect(await (await f.call("GET", path + "/events")).text()).toContain(
      record.id,
    );
    expect(
      (await f.call("POST", path + "/stop", { expectedVersion: 3 })).status,
    ).toBe(200);
    expect(
      (await f.call("POST", path + "/reload", { ...body, expectedVersion: 4 }))
        .status,
    ).toBe(409);
  } finally {
    f.close();
  }
}, 12000);
it("handles port collisions and terminates on readiness timeout", async () => {
  const port = createServer();
  port.listen(0, "127.0.0.1");
  await once(port, "listening");
  try {
    const address = port.address();
    if (!address || typeof address === "string") throw Error("No port");
    await expect(
      new PreviewPool().send("j", address.port, "start", "Hello"),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      new PreviewPool(0).send("j", 0, "start", "Hello"),
    ).rejects.toMatchObject({ status: 504 });
  } finally {
    port.close();
  }
});
it("computes a stable policy chain and fails closed on a cycle or pool failure", () => {
  const engine = new DefaultLiveSandboxAdapter(),
    snapshot = LiveSandboxCreateSchema.parse(input);
  expect(engine.evaluateAndBoot(snapshot, "initial")).toEqual(
    engine.evaluateAndBoot(snapshot, "initial"),
  );
  const rule = snapshot.rules[0];
  expect(
    engine.evaluateAndBoot(
      { ...snapshot, rules: [{ ...rule, effect: "deny" }] },
      "initial",
    ).allowed,
  ).toBe(false);
  expect(() =>
    engine.evaluateAndBoot(
      { ...snapshot, rules: [{ ...rule, dependsOn: ["reload"] }] },
      "initial",
    ),
  ).toThrow();
  expect(() =>
    engine.evaluateAndBoot({ ...snapshot, simulateDegraded: true }, "initial"),
  ).toThrow();
});
import {
  credentials,
  Metadata,
  status,
  type ServiceError,
} from "@grpc/grpc-js";
import {
  startPreviewRpc,
  serviceDefinition,
} from "../../core/live/preview_rpc";
import { policyFor } from "../../core/live/preview_policy";
import { websiteBuilderCoreF05StateF05 as preview } from "../../src/db/prod_schema";
import { eq } from "drizzle-orm";
it("checks signed revisions over gRPC, rejects a foreign key and distrusts altered policy even after a cache hit", async () => {
  const f = await openFixture((db) => createF05Module(db), ":memory:");
  const rpc = await startPreviewRpc(f.db, 0, new TenantRateLimiter(102, 0));
  const client = new (serviceDefinition())(
    "127.0.0.1:" + rpc.port,
    credentials.createInsecure(),
  );
  try {
    const { record } = await (await f.call("POST", "", input)).json();
    const row = f.db
      .select()
      .from(preview)
      .where(eq(preview.id, record.id))
      .get()!;
    const args = { id: row.id, version: 1, checksum: row.auditChecksum };
    const call = (token: string) =>
      new Promise<{ allowed: boolean; checksum: string }>((resolve, reject) => {
        const m = new Metadata();
        m.set("x-api-key", token);
        client.check(
          args,
          m,
          { deadline: Date.now() + 2500 },
          (
            err: ServiceError | null,
            reply: { allowed: boolean; checksum: string },
          ) => (err ? reject(err) : resolve(reply)),
        );
      });
    await expect(call(f.peer)).rejects.toMatchObject({
      code: status.PERMISSION_DENIED,
    });
    await expect(call(f.viewer)).resolves.toEqual({
      allowed: true,
      checksum: row.auditChecksum,
    });
    const samples: number[] = [];
    for (let i = 0; i < 100; i++) {
      const t = performance.now();
      const result = await call(f.viewer);
      samples.push(performance.now() - t);
      expect(result.allowed).toBe(true);
    }
    expect(samples.sort((a, b) => a - b)[98]).toBeLessThan(12);
    const signer = policyFor(f.db);
    const cold: number[] = [];
    for (let i = 0; i < 100; i++) {
      const bound = { ...row, id: crypto.randomUUID() };
      const payload = signer.issue(bound, { n: i });
      const { id, tenantId, idempotencyKey, status, version } = bound;
      const candidate = {
        ...bound,
        payloadJson: JSON.stringify(payload),
        auditChecksum: sha256Checksum({
          id,
          tenantId,
          idempotencyKey,
          status,
          payload,
          version,
        }),
      };
      const started = performance.now();
      const allowed = signer.verify(candidate);
      cold.push(performance.now() - started);
      expect(allowed).toBe(true);
      const altered = { ...payload, n: i + 1 };
      expect(
        signer.verify({
          ...candidate,
          payloadJson: JSON.stringify(altered),
          auditChecksum: sha256Checksum({
            id,
            tenantId,
            idempotencyKey,
            status,
            payload: altered,
            version,
          }),
        }),
      ).toBe(false);
    }
    expect(cold.sort((a, b) => a - b)[98]).toBeLessThan(45);
    console.info("Preview P99 ms", { rpc: samples[98], cold: cold[98] });
    const payload = JSON.parse(row.payloadJson);
    payload.previewPort++;
    f.db
      .update(preview)
      .set({ payloadJson: JSON.stringify(payload) })
      .where(eq(preview.id, row.id))
      .run();
    await expect(call(f.viewer)).rejects.toMatchObject({
      code: status.PERMISSION_DENIED,
    });
    expect(
      (
        await f.call("POST", "/" + row.id + "/start", {
          expectedVersion: 1,
          source: "hello",
        })
      ).status,
    ).toBe(403);
    expect(
      (await f.call("PATCH", "/" + row.id, { expectedVersion: 1 })).status,
    ).toBe(403);
    await expect(call(f.viewer)).rejects.toMatchObject({
      code: status.RESOURCE_EXHAUSTED,
    });
  } finally {
    client.close();
    rpc.stop();
    f.close();
  }
}, 15000);
import {
  TenantRateLimiter,
  sha256Checksum,
} from "../../src/server/prod/runtime_primitives";
