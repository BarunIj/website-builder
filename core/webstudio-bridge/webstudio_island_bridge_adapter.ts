import { createHash } from "node:crypto";
import type {
  PropField,
  SyncDirection,
} from "./webstudio_island_bridge_schema";

export interface SyncWebstudioIslandParams {
  bridgeId: string;
  componentName: string;
  direction: SyncDirection;
  cssLayerName: string;
  enforceScopedCssLayer: boolean;
  sourceProps: PropField[];
  targetProps?: PropField[];
  rawCss?: string;
}

export interface WebstudioIslandManifest {
  format: "r05-webstudio-island-esm";
  version: "1.0.0";
  bridgeId: string;
  componentName: string;
  direction: SyncDirection;
  entryModule: string;
  cssLayerName: string;
  scopedLayerApplied: boolean;
  props: PropField[];
  propParityPct: number;
  mismatchedProps: string[];
}

export interface SyncWebstudioIslandOutput {
  esmManifest: WebstudioIslandManifest;
  scopedCss: string;
  scopedLayerApplied: boolean;
  propParityPct: number;
  mismatchedProps: string[];
  manifestSha256: string;
}

function normalizeProps(props: PropField[]): PropField[] {
  return [...props]
    .map((prop) => ({
      name: prop.name,
      type: prop.type,
      required: prop.required ?? false,
      ...(prop.defaultValue !== undefined
        ? { defaultValue: prop.defaultValue }
        : {}),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function computePropParity(
  sourceProps: PropField[],
  targetProps?: PropField[],
): { propParityPct: number; mismatchedProps: string[] } {
  if (!targetProps || targetProps.length === 0) {
    return { propParityPct: 100, mismatchedProps: [] };
  }

  const sourceMap = new Map<string, PropField>();
  for (const prop of normalizeProps(sourceProps)) {
    sourceMap.set(prop.name, prop);
  }

  const targetMap = new Map<string, PropField>();
  for (const prop of normalizeProps(targetProps)) {
    targetMap.set(prop.name, prop);
  }

  const allNames = Array.from(
    new Set([...sourceMap.keys(), ...targetMap.keys()]),
  ).sort((a, b) => a.localeCompare(b));

  const mismatchedProps: string[] = [];

  for (const name of allNames) {
    const src = sourceMap.get(name);
    const tgt = targetMap.get(name);

    if (!src || !tgt) {
      mismatchedProps.push(name);
      continue;
    }

    if (
      src.type !== tgt.type ||
      src.required !== tgt.required ||
      src.defaultValue !== tgt.defaultValue
    ) {
      mismatchedProps.push(name);
    }
  }

  if (allNames.length === 0) {
    return { propParityPct: 100, mismatchedProps: [] };
  }

  const matchedCount = allNames.length - mismatchedProps.length;
  const propParityPct =
    Math.round((matchedCount / allNames.length) * 10000) / 100;

  return { propParityPct, mismatchedProps };
}

function wrapScopedCssLayer(
  rawCss: string,
  cssLayerName: string,
  enforceScopedCssLayer: boolean,
): { scopedCss: string; scopedLayerApplied: boolean } {
  const trimmed = rawCss.trim();
  if (!enforceScopedCssLayer) {
    return { scopedCss: trimmed, scopedLayerApplied: false };
  }

  if (trimmed.length === 0) {
    return { scopedCss: "", scopedLayerApplied: true };
  }

  const layerHeader = `@layer ${cssLayerName} {`;
  if (trimmed.startsWith(layerHeader)) {
    return { scopedCss: trimmed, scopedLayerApplied: true };
  }

  const indented = trimmed
    .split("\n")
    .map((line) => (line.length > 0 ? `  ${line}` : ""))
    .join("\n");

  return {
    scopedCss: `${layerHeader}\n${indented}\n}`,
    scopedLayerApplied: true,
  };
}

export function syncWebstudioIsland(
  params: SyncWebstudioIslandParams,
): SyncWebstudioIslandOutput {
  const normalizedSource = normalizeProps(params.sourceProps);
  const { propParityPct, mismatchedProps } = computePropParity(
    normalizedSource,
    params.targetProps,
  );

  const { scopedCss, scopedLayerApplied } = wrapScopedCssLayer(
    params.rawCss ?? "",
    params.cssLayerName,
    params.enforceScopedCssLayer,
  );

  const esmManifest: WebstudioIslandManifest = {
    format: "r05-webstudio-island-esm",
    version: "1.0.0",
    bridgeId: params.bridgeId,
    componentName: params.componentName,
    direction: params.direction,
    entryModule: `./islands/${params.componentName}.mjs`,
    cssLayerName: params.cssLayerName,
    scopedLayerApplied,
    props: normalizedSource,
    propParityPct,
    mismatchedProps,
  };

  const manifestSha256 = createHash("sha256")
    .update(JSON.stringify(esmManifest))
    .digest("hex");

  return {
    esmManifest,
    scopedCss,
    scopedLayerApplied,
    propParityPct,
    mismatchedProps,
    manifestSha256,
  };
}
