import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  closeSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import {
  localTemplatesData,
  VENDORED_TEMPLATE_PATHS,
} from "../src/shared/templates.ts";

const require = createRequire(import.meta.url);
const project = require("../package.json");
const sdkName = "@dyad-sh/supabase-management-js";
const sdkDirectory = "vendor/supabase-management-js";

function assertNoNestedGit(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const child = path.join(directory, entry.name);
    if (
      (directory === "." && entry.name === ".git") ||
      entry.name === "node_modules"
    )
      continue;
    assert.notEqual(entry.name, ".git", `Nested Git metadata at ${child}`);
    assert.notEqual(
      entry.name,
      ".gitmodules",
      `Submodule configuration at ${child}`,
    );
    if (entry.isDirectory()) assertNoNestedGit(child);
  }
}

assertNoNestedGit(".");
const trackedFiles = execFileSync("git", ["ls-files", "--stage", "-z"], {
  encoding: "utf8",
  maxBuffer: 8 * 1024 * 1024,
})
  .split("\0")
  .filter(Boolean);
assert.ok(trackedFiles.length, "Expected tracked source files");
const pointerHeader = Buffer.from("version https://git-lfs.github.com/spec/v1");
const prefix = Buffer.alloc(pointerHeader.length);
let largest = { name: "", size: 0 };
for (const entry of trackedFiles) {
  const tab = entry.indexOf("\t");
  const mode = entry.slice(0, tab).split(" ")[0];
  const file = entry.slice(tab + 1);
  assert.notEqual(mode, "160000", `Gitlink at ${file}`);
  assert.ok(
    !file
      .split("/")
      .some((part) => ["node_modules", "out", ".vite"].includes(part)),
    `Generated output is tracked at ${file}`,
  );
  if (mode === "120000") continue;
  const stat = lstatSync(file);
  if (stat.size > largest.size) largest = { name: file, size: stat.size };
  const fd = openSync(file, "r");
  try {
    const read = readSync(fd, prefix, 0, prefix.length, 0);
    assert.ok(
      read !== prefix.length || !prefix.equals(pointerHeader),
      `Unresolved Git LFS pointer at ${file}`,
    );
  } finally {
    closeSync(fd);
  }
}

for (const directory of [...VENDORED_TEMPLATE_PATHS, sdkDirectory]) {
  assert.ok(
    lstatSync(path.join(directory, "package.json")).isFile(),
    `Missing vendored package ${directory}`,
  );
}
assert.deepEqual(
  localTemplatesData
    .filter(({ localPath }) => localPath)
    .map(({ localPath }) => localPath),
  [...VENDORED_TEMPLATE_PATHS],
);
assert.ok(
  localTemplatesData.every(({ githubUrl }) => githubUrl === undefined),
  "Built-in templates must use local copies",
);
assert.equal(project.dependencies[sdkName], "file:./" + sdkDirectory);
assert.equal(
  realpathSync(require.resolve(sdkName)),
  realpathSync(path.join(sdkDirectory, "dist/index.js")),
);
console.log(
  `Verified ${trackedFiles.length} tracked files, local templates, and SDK resolution. Largest file: ${largest.name} (${largest.size} bytes).`,
);
