import {
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
} from "../../src/server/prod/db_repositories";
import { websiteBuilderCoreF01StateF01 as table } from "../../src/db/prod_schema";
import { LocalFirstFullStackAiAppCodegenService } from "../../core/local-first/local_first_full_stack_ai_app_codegen_service";
import { LocalFirstCodegenCreateSchema } from "../../core/local-first/local_first_full_stack_ai_app_codegen_schema";
import { it, expect, vi } from "vitest";
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  readdirSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createF01Module } from "../../src/server/prod/routes/f01_route";
import { sourceFile, publish } from "../../core/local-first/workspace_adapter";
import { contract, openFixture } from "./http";
const input = {
  appName: "Garden",
  prompt: "Make a garden",
  tasks: [
    { id: "ui", targetPath: "src/App.tsx", dependsOn: ["api"] },
    { id: "api", targetPath: "api.ts" },
  ],
};
contract((db) => createF01Module(db, undefined, ""), input, {
  ...input,
  appName: "Office",
});
it("rejects cycles, unknown dependencies, repeated paths, syntax errors and workspace escapes", async () => {
  const f = await openFixture(createF01Module, ":memory:");
  try {
    for (const bad of [
      { dependsOn: ["ui"] },
      { dependsOn: ["missing"] },
      { id: "ui" },
      { targetPath: "../secret.ts" },
      { targetPath: "C:\\secret.ts" },
      { targetPath: "src/app.tsx" },
      { source: "const = broken" },
    ]) {
      expect(
        (
          await f.call("POST", "", {
            ...input,
            tasks: [input.tasks[0], { ...input.tasks[1], ...bad }],
          })
        ).status,
      ).toBe(400);
    }
    expect(f.usage()).toHaveLength(0);
  } finally {
    f.close();
  }
});
it("validates local model output before applying and restores a checkpoint after edits", async () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-"));
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({
        response: JSON.stringify({
          "src/App.tsx": "export default ()=> <main>Garden</main>",
          "api.ts": "export const plants = []",
        }),
      }),
    )
    .mockRejectedValue(new Error("Unavailable"));
  const f = await openFixture(
    (db) => createF01Module(db, root, "local", send),
    ":memory:",
  );
  try {
    const { draft, degraded } = await (
      await f.call("POST", "/draft", input)
    ).json();
    expect(degraded).toBe(false);
    expect(
      (await (await f.call("POST", "/draft", input)).json()).degraded,
    ).toBe(true);
    const { record } = await (await f.call("POST", "", draft)).json();
    expect(record.payload.artifact.executionOrder).toEqual(["api", "ui"]);
    expect(readdirSync(root)).toEqual([]);
    const path = "/" + record.id + "/restore",
      body = { expectedVersion: 1 };
    expect((await f.call("POST", path, body, f.peer)).status).toBe(404);
    expect((await f.call("POST", path, { expectedVersion: 5 })).status).toBe(
      409,
    );
    const { folder } = await (await f.call("POST", path, body)).json();
    const file = join(root, folder, "api.ts");
    expect(readFileSync(file, "utf8")).toBe("export const plants = []");
    writeFileSync(file, "broken");
    expect((await f.call("POST", path, body)).status).toBe(200);
    expect(readFileSync(file, "utf8")).toBe("export const plants = []");
    expect(
      await (await f.call("GET", "/" + record.id + "/events")).text(),
    ).toContain("checkpoint");
  } finally {
    f.close();
    rmSync(root, { recursive: true, force: true });
  }
});
it("retains the last workspace on partial write and refuses checksum mismatches", () => {
  const root = mkdtempSync(join(tmpdir(), "checkpoint-"));
  try {
    const files = [
      sourceFile("a.ts", "const a = 1"),
      sourceFile("b.ts", "const b = 2"),
    ];
    const { folder } = publish(root, "one", "id", files);
    expect(() =>
      publish(root, "one", "id", files, (p, t) => {
        if (p.endsWith("b.ts")) throw Error("full");
        writeFileSync(p, t);
      }),
    ).toThrow("full");
    expect(() =>
      publish(root, "one", "id", [{ ...files[0], source: "tamper" }]),
    ).toThrow("mismatch");
    expect(readdirSync(root)).toEqual([folder]);
    expect(readFileSync(join(root, folder, "b.ts"), "utf8")).toBe(
      "const b = 2",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("recovers a complete two-file application during a model outage and rejects a reordered checkpoint", async () => {
  const root = mkdtempSync(join(tmpdir(), "offline-app-"));
  const f = await openFixture(
    (db) => createF01Module(db, root, ""),
    ":memory:",
  );
  try {
    const { draft, degraded } = await (
      await f.call("POST", "/draft", input)
    ).json();
    expect(degraded).toBe(true);
    expect(draft.tasks[0].source).toContain("Garden");
    expect(draft.tasks[1].source).toContain("Response.json");
    const { record } = await (await f.call("POST", "", draft)).json();
    const restore = () =>
      f.call("POST", "/" + record.id + "/restore", { expectedVersion: 1 });
    const { folder } = await (await restore()).json();
    expect(readFileSync(join(root, folder, "api.ts"), "utf8")).toBe(
      draft.tasks[1].source,
    );
    const payload = record.payload;
    payload.artifact.generatedFiles.reverse();
    f.db
      .update(table)
      .set({ payloadJson: JSON.stringify(payload) })
      .run();
    expect((await restore()).status).toBe(409);
    expect(readFileSync(join(root, folder, "api.ts"), "utf8")).toBe(
      draft.tasks[1].source,
    );
  } finally {
    f.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("keeps complete checkpoints through breaker opening and meets local control read budgets", async () => {
  const f = await openFixture(createF01Module, ":memory:");
  try {
    const service = new LocalFirstFullStackAiAppCodegenService(
      new DrizzleFeatureStateRepository(f.db, table),
      new DrizzleUsageLedgerRepository(f.db),
    );
    const data = LocalFirstCodegenCreateSchema.parse({
      ...input,
      simulateDegraded: true,
    });
    let id = "",
      digest = "";
    for (let i = 0; i < 6; i++) {
      const started = performance.now();
      const { row, degraded } = service.create({
        tenantId: "one",
        actorId: "owner",
        idempotencyKey: "failure-" + i,
        input: data,
      });
      expect(performance.now() - started).toBeLessThan(500);
      const artifact = JSON.parse(row.payloadJson).artifact;
      expect(degraded).toBe(true);
      expect(
        artifact.generatedFiles.map((file: { path: string }) => file.path),
      ).toEqual(["api.ts", "src/App.tsx"]);
      if (i === 5) expect(artifact.reason).toBe("CIRCUIT_BREAKER_OPEN");
      if (i > 0) expect(artifact.pipelineDigest).toBe(digest);
      digest = artifact.pipelineDigest;
      id = row.id;
    }
    const times: number[] = [];
    const start = performance.now();
    for (let i = 0; i < 1000; i++) {
      const t = performance.now();
      const row = service.getById("one", id);
      times.push(performance.now() - t);
      if (row?.id !== id) throw Error("Missing checkpoint");
    }
    const elapsed = performance.now() - start;
    expect(1000000 / elapsed).toBeGreaterThanOrEqual(500);
    expect(times.sort((a, b) => a - b)[949]).toBeLessThan(180);
    expect(process.memoryUsage.rss()).toBeLessThanOrEqual(1_200_000_000);
  } finally {
    f.close();
  }
});
