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
