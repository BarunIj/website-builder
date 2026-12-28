import ts from "typescript";
import { sha256Checksum } from "../../src/server/prod/runtime_primitives";
import type { AstClickToEditOperation } from "./ast_tagged_visual_click_to_edit_mode_schema";
export interface Revision {
  source: string;
  before: string;
  digest: string;
  props: Record<string, string>;
  node: string;
}
export class SelectionError extends Error {}
function locate(source: string, id: string) {
  const file = ts.createSourceFile(
    "source.tsx",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const parsed = ts.transpileModule(source, {
    fileName: "source.tsx",
    reportDiagnostics: true,
    compilerOptions: { jsx: ts.JsxEmit.Preserve, module: ts.ModuleKind.ESNext },
  });
  if (parsed.diagnostics?.length) throw new SyntaxError("Invalid TSX");
  const candidates: Array<ts.JsxOpeningElement | ts.JsxSelfClosingElement> = [];
  function visit(node: ts.Node) {
    if (
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
      node.attributes.properties.some(
        (p) =>
          ts.isJsxAttribute(p) &&
          p.name.getText(file) === "data-dyad-id" &&
          p.initializer &&
          ts.isStringLiteral(p.initializer) &&
          p.initializer.text === id,
      )
    )
      candidates.push(node);
    ts.forEachChild(node, visit);
  }
  visit(file);
  if (candidates.length !== 1)
    throw new SelectionError("Selection is missing or ambiguous");
  const selected = candidates[0];
  const attributes = new Map<string, ts.JsxAttribute>();
  const props: Record<string, string> = {};
  for (const p of selected.attributes.properties) {
    if (!ts.isJsxAttribute(p)) throw new SelectionError("Cannot edit a spread");
    const key = p.name.getText(file);
    if (attributes.has(key)) throw new SelectionError("Duplicate attribute");
    attributes.set(key, p);
    if (
      p.initializer &&
      ts.isStringLiteral(p.initializer) &&
      ["title", "className", "aria-label", "alt"].includes(key)
    )
      props[key] = p.initializer.text;
  }
  return { file, selected, attributes, props };
}
export function edit(
  source: string,
  id: string,
  changes: AstClickToEditOperation[],
): Revision {
  const before = source;
  for (const { prop, nextValue, previousValue } of changes) {
    if (
      !["title", "className", "aria-label", "alt"].includes(prop) ||
      /["<>\r\n&]/.test(nextValue)
    )
      throw new SyntaxError("Only static display attributes are editable");
    const { file, selected, attributes, props } = locate(source, id);
    const prev = attributes.get(prop);
    if (
      (prev && !Object.hasOwn(props, prop)) ||
      (previousValue !== undefined && props[prop] !== previousValue)
    )
      throw new SelectionError("Original value has changed");
    const start = prev?.getStart(file) ?? selected.tagName.end;
    source =
      source.slice(0, start) +
      (prev ? "" : " ") +
      prop +
      '="' +
      nextValue +
      '"' +
      source.slice(prev?.end ?? start);
  }
  const { selected, file, props } = locate(source, id);
  return {
    source,
    before,
    props,
    node: selected.tagName.getText(file),
    digest: sha256Checksum(source),
  };
}
