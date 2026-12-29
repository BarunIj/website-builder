import { expect, it } from "vitest";
import { contract, openFixture } from "./http";
import { createF11Module } from "../../src/server/prod/routes/f11_route";
const spans = [
  {
    traceId: "trace-123",
    spanId: "span",
    operation: "op",
    statusCode: 503,
    latencyMs: 315,
    costUsd: 2,
    attributes: { key: "discard-me" },
  },
];
const input = { serviceName: "deploy", spans };
contract(
  createF11Module,
  input,
  { ...input, serviceName: "another" },
  { sloTargetAvailability: 0.95 },
);
it("returns only measured data and never persists user attributes", async () => {
  const f = await openFixture(createF11Module, ":memory:");
  try {
    const sample = await f.call("POST", "/sample", {
      spans,
      headSampleRate: 0,
    });
    expect(await sample.json()).toMatchObject({
      errorSpansRetained: 1,
      retainedSpans: 1,
    });
    const res = await f.call("POST", "", input);
    expect(await res.json()).toMatchObject({
      record: {
        status: "slo_breach",
        payload: { evaluation: { availability: 0, totalCostUsd: 2 } },
      },
    });
    expect(await (await f.call("GET")).text()).not.toContain("discard-me");
    expect(f.usage().map((x) => x.units)).toEqual([1, 1]);
  } finally {
    f.close();
  }
});

import { OtlpQueue } from "../../telemetry/otel/otlp";
it("bounds the exporter, drops secrets, deduplicates receipts, and bills unsampled spans", async () => {
  const bodies: string[] = [],
    keys: string[] = [];
  let finish: () => void = () => {
    throw Error("Missing delivery");
  };
  const held = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const queue = new OtlpQueue(
    "https://collector.invalid/v1/traces",
    async (_url, opts) => {
      keys.push(new Headers(opts?.headers).get("idempotency-key") ?? "");
      bodies.push(String(opts?.body));
      await held;
      return new Response("{}");
    },
    1,
  );
  const f = await openFixture((db) => createF11Module(db, queue), ":memory:");
  try {
    const payload = {
      ...input,
      spans: [
        spans[0],
        { ...spans[0], spanId: "also" },
        {
          ...spans[0],
          spanId: "fast",
          latencyMs: 1,
          costUsd: 0,
          statusCode: 200,
        },
      ],
      headSampleRate: 0,
    };
    expect((await f.call("POST", "", payload)).status).toBe(201);
    expect((await f.call("POST", "", payload)).status).toBe(200);
    expect(f.usage().map((x) => x.units)).toEqual([3]);
    expect(queue.dropped).toBe(1);
    finish();
    await queue.flush();
    expect(queue.sent).toBe(1);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^[a-f0-9]{64}$/);
    expect(bodies[0]).not.toMatch(/discard-me|trace-123|deploy/);
    expect(
      JSON.parse(bodies[0]).resourceSpans[0].scopeSpans[0].spans[0].status.code,
    ).toBe(2);
  } finally {
    finish();
    f.close();
  }
});
it("limits retries during a collector outage without rolling back or rebilling", async () => {
  expect(() => new OtlpQueue("http://collector.invalid")).toThrow();
  const keys = new Set<string>();
  const q = new OtlpQueue(
    "https://collector.invalid",
    async (_url, options) => {
      keys.add(new Headers(options?.headers).get("idempotency-key")!);
      throw Error("offline");
    },
  );
  const f = await openFixture((db) => createF11Module(db, q), ":memory:");
  try {
    expect((await f.call("POST", "", input)).status).toBe(201);
    await q.flush();
    expect(q.failures).toBe(4);
    expect(q.dropped).toBe(1);
    expect(keys.size).toBe(1);
    expect(f.usage()).toHaveLength(1);
  } finally {
    f.close();
  }
});
