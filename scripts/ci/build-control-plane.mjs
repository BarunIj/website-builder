import { build } from "esbuild";
import { copyFile, mkdir, readdir, readFile } from "node:fs/promises";
const modules = (await readdir("src/server/prod/routes"))
  .filter((name) => /^f[0-9]{2}_route\.ts$/.test(name))
  .sort();
if (!modules.length) throw new Error("No feature routes");
const ids = modules.map((name) => name.slice(0, 3));
const dir = "dist/control-plane";
await mkdir(dir, { recursive: true });
await Promise.all([
  build({
    entryPoints: ["scripts/ci/control-plane/client.tsx"],
    bundle: true,
    platform: "browser",
    minify: true,
    define: {
      availableFeatures: JSON.stringify(ids),
      "process.env.NODE_ENV": '"production"',
    },
    outfile: dir + "/ci.js",
  }),
  build({
    stdin: {
      contents:
        modules
          .map(
            (name, i) =>
              "import { create" +
              ids[i].toUpperCase() +
              "Module as f" +
              i +
              ' } from "./routes/' +
              name +
              '";',
          )
          .join("\n") +
        "\nconst registeredModules = [" +
        ids.map((_, i) => "f" + i).join(",") +
        "];\n" +
        (await readFile("src/server/prod/ci_server.ts", "utf8")),
      loader: "ts",
      resolveDir: "src/server/prod",
    },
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
