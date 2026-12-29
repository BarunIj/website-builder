import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHmac } from "node:crypto";
import { expect, it } from "vitest";
import { contract, openFixture } from "./http";
import { createF13Module } from "../../src/server/prod/routes/f13_route";
const config = {
  secret: "x".repeat(32),
  url: "https://workflows.example.com/hook",
};
const input = {
  workflowId: "sync",
  targetUrl: config.url,
  eventType: "test.created",
  data: { key: "private-data" },
  maxRetries: 1,
};
contract((db) => createF13Module(db, config), input, {
  ...input,
  workflowId: "backup",
});
it("recovers a lease on restart, fences delayed results, and accepts a matching duplicate receipt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wf-"));
  const file = join(dir, "state");
  let now = Date.now() + 60000;
  const deliveries: string[] = [];
  const send: typeof fetch = async (url, init) => {
    expect(url).toBe(config.url);
    const h = new Headers(init?.headers);
    const id = h.get("idempotency-key")!;
    expect(h.get("x-signature-sha256")).toBe(
      createHmac("sha256", config.secret)
        .update(String(init?.body))
        .digest("hex"),
    );
    deliveries.push(id);
    if (deliveries.length === 1) now += 16000;
    return new Response(null, { status: 409, headers: { "x-event-id": id } });
  };
  const open = () =>
    openFixture((db) => createF13Module(db, config, send, () => now), file);
  let f = await open();
  try {
    expect(
      (
        await f.call("POST", "", {
          ...input,
          targetUrl: "https://foreign.invalid",
        })
      ).status,
    ).toBe(403);
    const created = await f.call("POST", "", input);
    expect(await created.text()).not.toContain("private-data");
    expect(
      await (await f.call("POST", "/outbox/poll", {})).json(),
    ).toMatchObject({ results: [{ status: "expired" }] });
    f.close();
    f = await open();
    expect(
      await (await f.call("POST", "/outbox/poll", {})).json(),
    ).toMatchObject({ results: [{ status: "delivered" }] });
    expect(deliveries).toHaveLength(2);
    expect(deliveries[1]).toBe(deliveries[0]);
    expect(await (await f.call("POST", "/outbox/poll", {})).json()).toEqual({
      results: [],
    });
    expect(
      (await f.call("POST", "/outbox/replay", { eventId: deliveries[0] }))
        .status,
    ).toBe(409);
  } finally {
    f.close();
    rmSync(dir, { force: true, recursive: true });
  }
});
it("quarantines an unacknowledged event and allows one scoped replay", async () => {
  let attempts = 0;
  const f = await openFixture(
    (db) =>
      createF13Module(db, config, async () => {
        attempts++;
        throw Error("private error");
      }),
    ":memory:",
  );
  try {
    const res = await f.call("POST", "", input);
    const { record } = (await res.json()) as {
      record: { payload: { eventId: string } };
    };
    const body = { eventId: record.payload.eventId };
    const polled = await Promise.all([
      f.call("POST", "/outbox/poll", {}),
      f.call("POST", "/outbox/poll", {}),
    ]);
    const replies = await Promise.all(polled.map((r) => r.text()));
    expect(attempts).toBe(1);
    expect(replies.join("")).toContain("dead_letter");
    expect((await f.call("POST", "/outbox/replay", body, f.peer)).status).toBe(
      409,
    );
    expect((await f.call("POST", "/outbox/replay", body)).status).toBe(200);
    expect((await f.call("POST", "/outbox/replay", body)).status).toBe(409);
  } finally {
    f.close();
  }
});
