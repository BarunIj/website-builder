import {
  mkdtempSync,
  mkdirSync,
  renameSync,
  rmSync,
  lstatSync,
  writeFileSync,
  realpathSync,
  existsSync,
} from "node:fs";
import { join, dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import ts from "typescript";
import { sha256Checksum } from "../../src/server/prod/runtime_primitives";
import type { LocalFirstCodegenCreateInput } from "./local_first_full_stack_ai_app_codegen_schema";

export function validTarget(file: string) {
  return (
    file.length <= 256 &&
    file
      .split("/")
      .every(
        (p) =>
          /^[a-z0-9_-][a-z0-9_.-]{0,63}$/i.test(p) &&
          !p.endsWith(".") &&
          !/^(con|aux|prn|nul|com\d|lpt\d|node_modules)(\.|$)/i.test(p),
      ) &&
    /\.(?:jsx?|tsx?|mjs|css|json|html|svelte|astro)$/i.test(file)
  );
}
export function sourceFile(path: string, source: string) {
  if (!validTarget(path) || source.length > 65536 || source.includes("\0"))
    throw Error("Unsafe generated file");
  if (/\.(?:jsx?|tsx?|mjs)$/i.test(path)) {
    const result = ts.transpileModule(source, {
      reportDiagnostics: true,
      fileName: path,
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        jsx: ts.JsxEmit.Preserve,
        target: ts.ScriptTarget.ES2022,
      },
    });
    if (
      result.diagnostics?.some(
        (d) => d.category === ts.DiagnosticCategory.Error,
      )
    )
      throw Error("Invalid source");
  }
  if (/\.json$/i.test(path)) JSON.parse(source);
  return { path, source, contentHash: sha256Checksum(source) };
}
export function localSource(input: LocalFirstCodegenCreateInput, path: string) {
  const title = JSON.stringify(input.appName);
  if (/\.json$/i.test(path))
    return JSON.stringify({ name: input.appName, private: true });
  if (path.endsWith(".css"))
    return "main { max-width: 68rem; margin: auto; padding: 2rem; font: 1rem system-ui; }";
  if (/\.(?:html|svelte|astro)$/.test(path))
    return (
      "<main><h1>" +
      input.appName
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll("{", "&#123;") +
      "</h1></main>"
    );
  if (/\.[jt]sx$/.test(path))
    return (
      "export default function App(){return <main><h1>{" +
      title +
      "}</h1></main>}"
    );
  if (/(^|\/)api(?:\/[^/]+)?\.[jt]s$/i.test(path))
    return (
      "export function GET(){return Response.json({application:" + title + "})}"
    );
  return "export const applicationName = " + title + ";\n";
}
export function publish(
  root: string,
  tenant: string,
  id: string,
  files: ReturnType<typeof sourceFile>[],
  write = (p: string, s: string) =>
    writeFileSync(p, s, { flag: "wx", mode: 0o600 }),
) {
  if (!root || !files.length) throw Error("Missing workspace or source files");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (realpathSync(root) !== resolve(root) || lstatSync(root).isSymbolicLink())
    throw Error("Unsafe workspace root");
  const folder = sha256Checksum([tenant, id]);
  const destination = join(root, folder);
  const stage = mkdtempSync(join(root, ".writing-"));
  const backup = join(root, ".previous-" + randomUUID());
  try {
    for (const file of files) {
      if (
        !validTarget(file.path) ||
        sha256Checksum(file.source) !== file.contentHash
      )
        throw Error("Checkpoint mismatch");
      const target = join(stage, file.path);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      write(target, file.source);
    }
    const replacing = existsSync(destination);
    if (replacing) {
      if (!lstatSync(destination).isDirectory())
        throw Error("Unsafe workspace destination");
      renameSync(destination, backup);
    }
    try {
      renameSync(stage, destination);
    } catch (error) {
      if (replacing) renameSync(backup, destination);
      throw error;
    }
    if (replacing) rmSync(backup, { recursive: true, force: true });
    return { folder, files: files.map((f) => f.path) };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
