import { expect, it } from "vitest";
import { contract, openFixture } from "./http";
import { createF08Module } from "../../src/server/prod/routes/f08_route";
const input = {
  packageName: "@studio/heading",
  semver: "1.0.0",
  capabilities: ["dom-read"],
  bundleSource: "function onRender() { return { tag: 'section' }; }",
};
contract(createF08Module, input, { ...input, semver: "1.0.1" });
it("rejects client-injected outages and fabricated completion status without changing persisted state", async () => {
  const f = await openFixture(createF08Module, ":memory:");
  try {
    expect(
      (await f.call("POST", "", { ...input, simulateDegraded: true })).status,
    ).toBe(400);
    expect(f.usage()).toHaveLength(0);
    const response = await f.call("POST", "", input);
    expect(response.status).toBe(201);
    const { record } = (await response.json()) as {
      record: { id: string; status: string; payload: Record<string, unknown> };
    };
    expect(record.status).not.toBe("degraded_fallback");
    expect(
      (
        await f.call("PATCH", "/" + record.id, {
          expectedVersion: 1,
          status: "completed",
        })
      ).status,
    ).toBe(400);
    expect(f.usage()).toHaveLength(1);
    expect(record.payload.bundleSource).toBe(input.bundleSource);
    expect(record.payload.bundleIntegrityDigest).toMatch(/^[a-f0-9]{64}$/);
  } finally {
    f.close();
  }
});
it("limits rendering to an authenticated isolated endpoint and requires matching revision and quotas", async () => {
  let mode = "quota",
    calls = 0;
  const f = await openFixture(
    (db) =>
      createF08Module(
        db,
        { url: "https://isolated.example/render", token: "private" },
        async (_, init) => {
          calls++;
          expect((init.headers as Record<string, string>).authorization).toBe(
            "Bearer private",
          );
          const { tenantId, packageId, version, digest, source, network } =
            JSON.parse(String(init.body));
          expect(source).toBe(input.bundleSource);
          expect(network).toBe(false);
          return Response.json({
            tenantId,
            packageId,
            version,
            digest: mode === "wrong" ? "invalid" : digest,
            text: "Heading",
            cpuMs: mode === "quota" ? 99999 : 2,
            memoryMb: 4,
          });
        },
      ),
    ":memory:",
  );
  try {
    const { record } = await (await f.call("POST", "", input)).json();
    const install = (key = f.owner) =>
      f.call("POST", "/" + record.id + "/install", { expectedVersion: 1 }, key);
    expect((await install(f.viewer)).status).toBe(403);
    expect((await install(f.peer)).status).toBe(409);
    expect((await (await install()).json()).installation.capabilities).toEqual([
      "dom-read",
    ]);
    expect((await install()).status).toBe(409);
    expect(
      (
        await f.call("PATCH", "/" + record.id, {
          expectedVersion: 2,
          cpuQuotaMs: 50,
        })
      ).status,
    ).toBe(409);
    const render = (key = f.owner) =>
      f.call("POST", "/" + record.id + "/render", { expectedVersion: 2 }, key);
    expect((await render(f.viewer)).status).toBe(403);
    expect((await render(f.peer)).status).toBe(409);
    expect((await render()).status).toBe(502);
    mode = "wrong";
    expect((await render()).status).toBe(502);
    mode = "ok";
    expect((await (await render()).json()).receipt.text).toBe("Heading");
    expect(
      (
        await f.call("POST", "/" + record.id + "/uninstall", {
          expectedVersion: 2,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await f.call("POST", "/" + record.id + "/render", {
          expectedVersion: 3,
        })
      ).status,
    ).toBe(409);
    expect(calls).toBe(3);
  } finally {
    f.close();
  }
});
