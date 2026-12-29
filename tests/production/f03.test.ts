import { it, expect, beforeAll } from "vitest";
import { contract, openFixture } from "./http";
import { createF03Module } from "../../src/server/prod/routes/f03_route";
import {
  edit,
  prepareSourceParser,
} from "../../core/ast-tagged/source_adapter";
beforeAll(prepareSourceParser);
const input = {
  source:
    'const Page=()=> <div><h1 data-dyad-id="dyad:a" title="Start">A</h1><h1 title="Start">B</h1></div>',
  filePath: "src/App.tsx",
  astNodeId: "dyad:a",
  lamportClock: 1,
  operations: [{ prop: "title", previousValue: "Start", nextValue: "Changed" }],
};
contract(createF03Module, input, { ...input, filePath: "src/index.tsx" });
it("selects a single exact source node, preserves neighbors and rejects unsafe expressions", () => {
  const rev = edit(input.source, input.astNodeId, input.operations);
  expect(rev.source).toContain('title="Changed">A');
  expect(rev.source).toContain('title="Start">B');
  expect(() => edit(rev.source, "dyad:a", input.operations)).toThrow("changed");
  expect(() =>
    edit(rev.source, "dyad:a", [{ prop: "onClick", nextValue: "evil" }]),
  ).toThrow();
  expect(() =>
    edit(
      rev.source.replace('title="Changed"', "title={expr}"),
      "dyad:a",
      input.operations,
    ),
  ).toThrow();
  expect(() =>
    edit(
      rev.source.replace("<h1 title", '<h1 data-dyad-id="dyad:a" title'),
      "dyad:a",
      input.operations,
    ),
  ).toThrow();
});
it("rejects invalid syntax, stale IDs, and vector conflicts before undoing the committed edit", async () => {
  const f = await openFixture(createF03Module, ":memory:");
  try {
    expect(
      (await f.call("POST", "", { ...input, source: "const bad = <h1>" }))
        .status,
    ).toBe(400);
    expect(
      (await f.call("POST", "", { ...input, astNodeId: "dyad:stale" })).status,
    ).toBe(409);
    expect(
      (await f.call("POST", "", { ...input, vectorClock: { a: 2 } })).status,
    ).toBe(409);
    const { record } = await (await f.call("POST", "", input)).json();
    const path = "/" + record.id;
    const patch = {
      digest: record.payload.document.digest,
      vectorClock: record.payload.vectorClock,
      expectedVersion: 1,
      undo: true,
    };
    expect(
      (await f.call("PATCH", path, { ...patch, vectorClock: { alice: 99 } }))
        .status,
    ).toBe(409);
    const result = await (await f.call("PATCH", path, patch)).json();
    expect(result.record.payload.document.source).toBe(input.source);
    expect(result.record.payload.vectorClock.alice).toBeGreaterThan(
      record.payload.vectorClock.alice,
    );
    expect(await (await f.call("GET", "/events")).text()).toContain(record.id);
  } finally {
    f.close();
  }
});

import { AstTaggedVisualClickToEditModeService } from "../../core/ast-tagged/ast_tagged_visual_click_to_edit_mode_service";
import {
  createProdSqliteDb,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
} from "../../src/server/prod/db_repositories";
import { websiteBuilderCoreF03StateF03 as table } from "../../src/db/prod_schema";
it("reconciles repeated properties, maintains vector clocks, meters reads and isolates event streams during degradation", () => {
  const db = createProdSqliteDb();
  try {
    const service = new AstTaggedVisualClickToEditModeService(
      new DrizzleFeatureStateRepository(db, table),
      new DrizzleUsageLedgerRepository(db),
    );
    const actor = { tenantId: "one", actorId: "alice" };
    const args = {
      ...actor,
      idempotencyKey: "draft",
      input: { ...input, vectorClock: { bob: 1 }, simulateDegraded: true },
    };
    const fallback = service.create(args);
    expect(fallback.row.status).toBe("degraded_fallback");
    expect(service.create(args).deduplicated).toBe(true);
    const { id } = fallback.row;
    expect(service.list(actor).count).toBe(1);
    expect(service.getById({ ...actor, id })?.row.id).toBe(id);
    expect(service.getById({ ...actor, id, tenantId: "foreign" })).toBeNull();
    expect(service.streamSse({ ...actor, id })).toContain(id);
    expect(service.streamSse({ ...actor, tenantId: "foreign" })).not.toContain(
      id,
    );
    const request = {
      ...actor,
      id,
      input: {
        expectedVersion: 1,
        operations: [
          { prop: "title", nextValue: "new" },
          { prop: "title", nextValue: "last" },
        ],
      },
    };
    const updated = service.update(request);
    expect(updated?.payload.compactedProps.title).toBe("last");
    expect(updated?.payload.vectorClock.bob).toBe(1);
    expect(() => service.update(request)).toThrow(OptimisticLockError);
    expect(service.update({ ...request, id: "missing" })).toBeNull();
    for (let i = 0; i < 6; i++)
      service.create({ ...args, idempotencyKey: "fail-" + i });
    expect(
      service.update({
        ...request,
        input: { ...request.input, expectedVersion: 2 },
      })?.row.status,
    ).toBe("degraded_fallback");
    expect(service.softDelete({ ...actor, id }).deleted).toBe(true);
    expect(service.softDelete({ ...actor, id }).deleted).toBe(false);
  } finally {
    db.$client.close();
  }
});
import { WebSocket } from "ws";
import { once } from "node:events";
import { eq } from "drizzle-orm";
import { prodApiKeys } from "../../src/db/prod_schema";
import { sha256Hex } from "../../src/server/auth/prod_auth_guard";

it("publishes committed binary revisions to 50 authorized viewers, catches up and stops on revocation", async () => {
  const f = await openFixture(createF03Module, ":memory:", 180);
  const sockets: WebSocket[] = [];
  try {
    const { record } = await (await f.call("POST", "", input)).json();
    const path = "/" + record.id;
    const url = f.origin.replace("http:", "ws:") + f.base + path + "/watch";
    const signal = () => ({ signal: AbortSignal.timeout(3500) });
    const connect = (key: string) => {
      const ws = new WebSocket(url, { origin: f.origin });
      sockets.push(ws);
      ws.once("open", () => ws.send(Buffer.from(key)));
      return ws;
    };
    const revision = async (ws: WebSocket) => {
      const [data, binary] = await once(ws, "message", signal());
      const time = performance.now();
      const hint = JSON.parse(data.toString());
      return { time, binary, hint, version: hint.version };
    };
    const verifyFrame = ({
      binary,
      hint,
    }: Awaited<ReturnType<typeof revision>>) => {
      expect(binary).toBe(true);
      expect(hint).toEqual({
        id: record.id,
        version: expect.any(Number),
        checksum: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
    };
    const denied = connect(f.peer);
    expect((await once(denied, "close", signal()))[0]).toBe(1008);
    const clients = Array.from({ length: 50 }, () => connect(f.viewer));
    const initial = await Promise.all(clients.map(revision));
    initial.forEach(verifyFrame);
    expect(initial.every((h) => h.version === 1)).toBe(true);
    const delivered = Promise.all(clients.map(revision));
    const start = performance.now();
    expect((await f.call("PATCH", path, { expectedVersion: 1 })).status).toBe(
      200,
    );
    const updated = await delivered;
    updated.forEach(verifyFrame);
    expect(updated.every((h) => h.version === 2)).toBe(true);
    const p95 = updated.map((x) => x.time - start).sort((a, b) => a - b)[47];
    expect(p95).toBeLessThan(45);
    const reconnect = performance.now();
    const again = connect(f.viewer);
    const catchup = await revision(again);
    verifyFrame(catchup);
    expect(catchup.version).toBe(2);
    expect(catchup.time - reconnect).toBeLessThan(250);
    console.info("Revision latency in ms", {
      p95,
      reconnect: catchup.time - reconnect,
    });
    f.db
      .update(prodApiKeys)
      .set({ revokedAt: Date.now() })
      .where(eq(prodApiKeys.keyHash, sha256Hex(f.viewer)))
      .run();
    const closed = Promise.all(
      [...clients, again].map((ws) => once(ws, "close", signal())),
    );
    expect((await f.call("PATCH", path, { expectedVersion: 2 })).status).toBe(
      200,
    );
    expect((await closed).every(([code]) => code === 1008)).toBe(true);
  } finally {
    for (const ws of sockets) ws.terminate();
    f.close();
  }
}, 12000);

it("aligns Web Tree-sitter and TypeScript after non-BMP source text", () => {
  const prefix = 'const title = "💡";\n';
  const changed = edit(
    prefix + input.source,
    input.astNodeId,
    input.operations,
  );
  expect(changed.source).toBe(
    prefix + input.source.replace('title="Start"', 'title="Changed"'),
  );
});
