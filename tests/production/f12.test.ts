import { it, expect } from "vitest";
import { contract, openFixture } from "./http";
import { mintMcpCapabilityToken } from "../../api/mcp/typed_mcp_server_tool_schema_contract_adapter";
import { createF12Module } from "../../src/server/prod/routes/f12_route";
const secret = "x".repeat(48);
const input = { name: "add_note", arguments: { text: "Keep this note" } };
contract((db) => createF12Module(db, secret), input, {
  ...input,
  arguments: { text: "A different note" },
});
it("lists server-defined tools, rejects forged definitions, invalid arguments and expired tokens", async () => {
  const f = await openFixture((db) => createF12Module(db, secret), ":memory:");
  try {
    for (const method of ["tools/list", "initialize", "ping"]) {
      const response = await f.call("POST", "/mcp", {
        method,
        id: 1,
        jsonrpc: "2.0",
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toHaveProperty("result");
    }
    expect((await (await f.call("GET", "/tools")).json()).tools).toHaveLength(
      2,
    );
    for (const body of [
      { name: "fake", arguments: {} },
      { ...input, arguments: { value: 5 } },
      { ...input, tool: { riskLevel: "read_only" } },
      { ...input, arguments: { text: "", other: 5 } },
    ])
      expect((await f.call("POST", "", body)).status).toBe(400);
    const token = mintMcpCapabilityToken({
      signingSecret: secret,
      tenantId: "one",
      toolName: "add_note",
      expiresAtMs: Date.now() - 100,
    });
    expect(
      (await f.call("POST", "", { ...input, capabilityToken: token })).status,
    ).toBe(403);
  } finally {
    f.close();
  }
});
it("executes only an approved invocation once, including concurrent retries, and isolates notes", async () => {
  const f = await openFixture((db) => createF12Module(db, secret), ":memory:");
  try {
    const rpc = async (name: string, args: object, owner = f.owner) => {
      const response = await f.call(
        "POST",
        "/mcp",
        {
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: { name, arguments: args },
        },
        owner,
        { "idempotency-key": name },
      );
      return JSON.parse((await response.json()).result.content[0].text).record;
    };
    const row = await rpc(input.name, input.arguments);
    expect(row.status).toBe("pending_approval");
    const path = "/" + row.id + "/approve";
    const decision = { decision: "approve", expectedVersion: 1 };
    expect((await f.call("POST", path, decision, f.peer)).status).toBe(404);
    expect((await f.call("POST", path, decision, f.viewer)).status).toBe(403);
    expect(
      (await f.call("POST", path, { ...decision, expectedVersion: 4 })).status,
    ).toBe(409);
    const results = await Promise.all([
      f.call("POST", path, decision),
      f.call("POST", path, decision),
    ]);
    expect(results.map((x) => x.status).sort()).toEqual([200, 409]);
    expect(
      (await rpc("list_notes", {})).payload.executionResult.output.notes,
    ).toEqual([{ id: row.id, text: input.arguments.text }]);
    expect(
      (await rpc("list_notes", {}, f.peer)).payload.executionResult.output
        .notes,
    ).toEqual([]);
    expect(
      await (await f.call("GET", "/" + row.id + "/events")).text(),
    ).toContain("executed");
  } finally {
    f.close();
  }
});
it("checks expiry again when approving and permits rejection only", async () => {
  let now = Date.now();
  const f = await openFixture(
    (db) => createF12Module(db, secret, () => now),
    ":memory:",
  );
  try {
    const { record } = await (await f.call("POST", "", input)).json();
    now += 300001;
    const path = "/" + record.id + "/approve";
    expect(
      (await f.call("POST", path, { decision: "approve", expectedVersion: 1 }))
        .status,
    ).toBe(403);
    expect(
      (await f.call("POST", path, { decision: "reject", expectedVersion: 1 }))
        .status,
    ).toBe(200);
    expect(
      (await f.call("POST", path, { decision: "approve", expectedVersion: 2 }))
        .status,
    ).toBe(409);
  } finally {
    f.close();
  }
});
