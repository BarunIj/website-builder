import { expect, it } from "vitest";
import { contract, openFixture } from "./http";
import { createF02Module } from "../../src/server/prod/routes/f02_route";
const input = {
  prompt: "Name the value",
  targetModel: "gpt-5-codex",
  files: [
    {
      path: "src/a.ts",
      originalContent: "export const a=1",
      patchedContent: "export const b=1",
    },
  ],
};
contract(createF02Module, input, { ...input, prompt: "Rename the value" });
it("rejects client-injected outages and fabricated completion status without changing persisted state", async () => {
  const f = await openFixture(createF02Module, ":memory:");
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
    expect(record.payload.unifiedDiff).toContain("+export const b=1");
  } finally {
    f.close();
  }
});

import { createF10Module } from "../../src/server/prod/routes/f10_route";
it("streams a provider edit, discards caller-provided replacements and never saves a truncated patch", async () => {
  const request = { ...input, targetModel: "gpt-5-codex" };
  let calls = 0;
  const transport: typeof fetch = async (_url, options) => {
    expect(JSON.parse(String(options?.body)).max_tokens).toBe(512);
    expect(options?.signal).toBeDefined();
    calls++;
    const chunks = ['{"patchedContent":"new', ' source"}']
      .map(
        (content) =>
          "data: " +
          JSON.stringify({ choices: [{ delta: { content } }] }) +
          "\n\n",
      )
      .join("");
    return new Response(chunks + (calls === 1 ? "data: [DONE]\n\n" : ""), {
      headers: { "content-type": "text/event-stream" },
    });
  };
  const f = await openFixture(
    (db) =>
      createF02Module(
        db,
        createF10Module(
          db,
          {
            endpoint: "https://r38.invalid/v1",
            key: "test-only",
            providers: ["openai"],
          },
          transport,
        ),
      ),
    ":memory:",
  );
  try {
    const ok = await (await f.call("POST", "/generate", request)).text();
    expect(ok).toContain("event: progress");
    expect(ok).toContain("+new source");
    expect((await f.call("POST", "/generate", request)).status).toBe(409);
    const failed = await f.call("POST", "/generate", request, f.owner, {
      "idempotency-key": "again",
    });
    expect(await failed.text()).toContain("GENERATION_INCOMPLETE");
    expect(
      ((await (await f.call("GET")).json()) as { items: unknown[] }).items,
    ).toHaveLength(1);
    expect(calls).toBe(2);
  } finally {
    f.close();
  }
});

it("aborts the upstream generation on disconnect before writing a partial diff", async () => {
  let abortSeen!: () => void;
  const disconnected = new Promise<void>((resolve) => {
    abortSeen = resolve;
  });
  const transport: typeof fetch = async (_url, init) => {
    const signal = init?.signal;
    if (!signal) throw Error("No upstream cancellation signal");
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          signal.addEventListener(
            "abort",
            () => {
              abortSeen();
              controller.error(new Error("Disconnected"));
            },
            { once: true },
          );
          controller.enqueue(
            new TextEncoder().encode(
              "data: " +
                JSON.stringify({
                  choices: [{ delta: { content: '{"patchedContent":"part' } }],
                }) +
                "\n\n",
            ),
          );
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  };
  const f = await openFixture(
    (db) =>
      createF02Module(
        db,
        createF10Module(
          db,
          {
            endpoint: "https://r38.invalid/v1",
            key: "private",
            providers: ["openai"],
          },
          transport,
        ),
      ),
    ":memory:",
  );
  try {
    const controller = new AbortController();
    const response = await fetch(f.origin + f.base + "/generate", {
      method: "POST",
      signal: controller.signal,
      headers: {
        "idempotency-key": "interrupt",
        "x-api-key": f.owner,
        "content-type": "application/json",
      },
      body: JSON.stringify(input),
    });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain("event: progress");
    controller.abort();
    await disconnected;
    expect((await (await f.call("GET")).json()).items).toHaveLength(0);
    expect(
      (
        await f.call("POST", "/generate", input, f.owner, {
          "idempotency-key": "interrupt",
        })
      ).status,
    ).toBe(409);
  } finally {
    f.close();
  }
});
