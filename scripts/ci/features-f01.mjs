import assert from "node:assert/strict";
import { join } from "node:path";
import { readFileSync } from "node:fs";
export function setup(env, dir) {
  Object.assign(env, {
    CODEGEN_WORKSPACES: join(dir, "codegen"),
    CODEGEN_MODEL: "",
  });
}
export async function beforeUpdate({ page, dir, row }) {
  const restored = page.waitForResponse((r) => r.url().endsWith("/restore"));
  await row.getByRole("button", { name: "Restore checkpoint" }).click();
  const reply = await restored;
  assert.equal(reply.status(), 200);
  const { folder } = await reply.json();
  assert.match(
    readFileSync(join(dir, "codegen", folder, "src/App.tsx"), "utf8"),
    /atelier-app/,
  );
}
