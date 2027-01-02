import { expect, it } from "vitest";
import { contract, openFixture } from "./http";
import { createF07Module } from "../../src/server/prod/routes/f07_route";
const input = {
  projectId: "site",
  targetProvider: "vercel",
  region: "iad",
  artifactDigest:
    "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
};
contract(createF07Module, input, { ...input, projectId: "site-two" });
it("rejects client-injected outages and fabricated completion status without changing persisted state", async () => {
  const f = await openFixture(createF07Module, ":memory:");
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
    expect(record.payload.artifactDigest).toBe(input.artifactDigest);
    expect(record.payload).not.toHaveProperty("deploymentUrl");
  } finally {
    f.close();
  }
});
import { hmacSha256Hex } from "../../src/server/prod/runtime_primitives";
it("keeps a failed delivery pending, binds the signed receipt and prevents replay", async () => {
  const secret = "k".repeat(40);
  let mode = "unsigned",
    calls = 0;
  const f = await openFixture(
    (db) =>
      createF07Module(
        db,
        { url: "https://edge.example/dispatch", token: "private", secret },
        async (_, init) => {
          calls++;
          expect((init.headers as Record<string, string>).authorization).toBe(
            "Bearer private",
          );
          const { tenantId, deploymentId, deploymentDigest } = JSON.parse(
            String(init.body),
          );
          const raw = JSON.stringify({
            tenantId,
            deploymentId: mode === "wrong" ? "other" : deploymentId,
            deploymentDigest,
            status: "deployed",
            deploymentUrl: "https://site.example/",
          });
          return new Response(raw, {
            headers: {
              "x-signature-sha256":
                mode === "unsigned" ? "0" : hmacSha256Hex(raw, secret),
            },
          });
        },
      ),
    ":memory:",
  );
  try {
    const { record } = await (await f.call("POST", "", input)).json();
    expect(record.status).toBe("queued");
    const dispatch = (key = f.owner) =>
      f.call(
        "POST",
        "/" + record.id + "/dispatch",
        { expectedVersion: 1 },
        key,
      );
    expect((await dispatch(f.viewer)).status).toBe(403);
    expect((await dispatch(f.peer)).status).toBe(409);
    expect((await dispatch()).status).toBe(502);
    mode = "wrong";
    expect((await dispatch()).status).toBe(502);
    mode = "ok";
    expect((await dispatch()).status).toBe(200);
    expect((await dispatch()).status).toBe(409);
    expect(calls).toBe(3);
    expect(
      (await (await f.call("GET", "/" + record.id)).json()).record.status,
    ).toBe("deployed");
  } finally {
    f.close();
  }
});

it("reconciles a signed delayed callback once without resending or accepting another deployment", async () => {
  const secret = "s".repeat(48);
  let sends = 0;
  const f = await openFixture(
    (db) =>
      createF07Module(
        db,
        { url: "https://edge.example/submit", token: "server", secret },
        async () => {
          sends++;
          return new Response(null, { status: 202 });
        },
      ),
    ":memory:",
  );
  try {
    const { record } = await (await f.call("POST", "", input)).json();
    const path = "/" + record.id;
    expect(
      (await f.call("POST", path + "/dispatch", { expectedVersion: 1 })).status,
    ).toBe(202);
    expect(
      (await f.call("POST", path + "/dispatch", { expectedVersion: 2 })).status,
    ).toBe(409);
    const data = {
      tenantId: "one",
      deploymentId: record.id,
      deploymentDigest: record.payload.deploymentDigest,
      status: "deployed",
      deploymentUrl: "https://site.example/live",
    };
    const raw = JSON.stringify(data);
    const callback = (
      receipt = raw,
      token = f.owner,
      signature = hmacSha256Hex(receipt, secret),
    ) =>
      f.call(
        "POST",
        path + "/callback",
        { expectedVersion: 2, receipt },
        token,
        { "x-signature-sha256": signature },
      );
    expect((await callback(raw, f.viewer)).status).toBe(403);
    expect((await callback(raw, f.peer)).status).toBe(409);
    expect((await callback(raw, f.owner, "bad")).status).toBe(403);
    expect(
      (await callback(JSON.stringify({ ...data, deploymentId: "other" })))
        .status,
    ).toBe(502);
    const responses = await Promise.all([callback(), callback()]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(sends).toBe(1);
    const saved = await (await f.call("GET", path)).json();
    expect(saved.record).toMatchObject({
      status: "deployed",
      version: 3,
      payload: { deploymentUrl: data.deploymentUrl },
    });
  } finally {
    f.close();
  }
});
