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
