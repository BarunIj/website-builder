import { build } from "esbuild";
import { copyFile, mkdir } from "node:fs/promises";
const dir = "dist/control-plane";
await mkdir(dir, { recursive: true });
await Promise.all([
  build({
    entryPoints: ["scripts/ci/control-plane/client.tsx"],
    bundle: true,
    platform: "browser",
    minify: true,
    define: { "process.env.NODE_ENV": '"production"' },
    outfile: dir + "/ci.js",
  }),
  build({
    entryPoints: ["src/server/prod/ci_server.ts"],
    bundle: true,
    platform: "node",
    target: "node24",
    format: "cjs",
    packages: "external",
    outfile: dir + "/server.cjs",
  }),
  ...["index.html", "ci.css"].map((name) =>
    copyFile("scripts/ci/control-plane/" + name, dir + "/" + name),
  ),
]);
