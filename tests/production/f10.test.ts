import { it, expect, vi } from "vitest";
import { createF10Module } from "../../src/server/prod/routes/f10_route";
import { contract, openFixture } from "./http";
const config = {
  endpoint: "https://r38.invalid/v1/chat/completions",
  key: "private",
  providers: ["google", "alibaba"],
};
const input = { prompt: "Teach me to use SQLite." };
contract((db) => createF10Module(db, config), input, {
  prompt: "Show me a PostgreSQL migration.",
});

it("rejects split credentials, blocked prompts, bad models, forbidden providers and exhausted budgets without egress", async () => {
  const send = vi.fn<typeof fetch>();
  const f = await openFixture(
    (db) => createF10Module(db, config, send),
    ":memory:",
  );
  try {
    for (const body of [
      {
        messages: [
          { role: "user", content: "sk-123456789" },
          { role: "assistant", content: "ABCDE123456" },
        ],
      },
      { prompt: "user@example.org", dlpMode: "block" },
      { ...input, maxCostUsd: 0.000001 },
      { ...input, model: "gpt-5-codex" },
    ]) {
      expect((await f.call("POST", "/stream", body)).status).toBe(403);
    }
    expect(
      (await f.call("POST", "/stream", { ...input, model: "unregistered" }))
        .status,
    ).toBe(400);
    expect(
      (await f.call("POST", "/stream", { ...input, simulateDegraded: true }))
        .status,
    ).toBe(400);
    expect(send).not.toHaveBeenCalled();
  } finally {
    f.close();
  }
});
it("redacts, retries a permitted alternative and streams deltas once", async () => {
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(
      new Response(
        'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"usage":{"total_tokens":22}}\n\ndata: [DONE]\n\n',
        { headers: { "Content-Type": "text/event-stream" } },
      ),
    );
  const f = await openFixture(
    (db) => createF10Module(db, config, send),
    ":memory:",
  );
  try {
    const body = {
      messages: [{ role: "user", content: "Tell user@example.org" }],
    };
    const result = await f.call("POST", "/stream", body);
    expect(result.status).toBe(200);
    expect(await result.text()).toContain("data: [DONE]");
    expect(send).toHaveBeenCalledTimes(2);
    const bodies = send.mock.calls.map(([, options]) =>
      JSON.parse(String(options?.body)),
    );
    expect(JSON.stringify(bodies)).not.toContain("user@example.org");
    expect(bodies[0].messages[0].content).toContain("REDACTED");
    expect(bodies[0].model).not.toBe(bodies[1].model);
    expect((await f.call("POST", "/stream", body)).status).toBe(409);
    expect(send).toHaveBeenCalledTimes(2);
    expect(await (await f.call("GET")).text()).not.toContain(
      "user@example.org",
    );
  } finally {
    f.close();
  }
});
it("never retries uncertain timeouts or leaks provider errors", async () => {
  const send = vi
    .fn<typeof fetch>()
    .mockRejectedValue(new DOMException("secret details", "TimeoutError"));
  const f = await openFixture(
    (db) => createF10Module(db, config, send),
    ":memory:",
  );
  try {
    const result = await f.call("POST", "/stream", input);
    expect(result.status).toBe(503);
    expect(await result.text()).not.toContain("secret details");
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    f.close();
  }
});
