import { createHash } from "node:crypto";
import {
  LAYOUT_ARCHETYPES,
  LOCAL_IFRAME_CSP_HEADER,
  type LayoutArchetype,
} from "./speculative_ui_racing_schema";

export interface GenerateSpeculativeVariantsParams {
  prompt: string;
  candidateModels: string[];
  smallModelDraftMode: boolean;
  designTokens?: Record<string, string>;
  maxVariants?: number;
  iframeSandboxPolicy?: string;
}

export interface SpeculativeVariant {
  variantId: string;
  model: string;
  archetype: LayoutArchetype;
  html: string;
  iframeCsp: string;
  iframeSandboxPolicy: string;
  accessibilityScore: number;
  visualContrastScore: number;
  overallScore: number;
  tokenCost: number;
  baselineTokenCost: number;
  sha256: string;
}

export interface SpeculativeRaceResult {
  promptSha256: string;
  raceSha256: string;
  variants: SpeculativeVariant[];
  winner: SpeculativeVariant;
  localIframeCsp: string;
  tokenSavingsPct: number;
  draftModeUsed: boolean;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function canonicalizeTokens(designTokens?: Record<string, string>): string {
  if (!designTokens) return "";
  return Object.entries(designTokens)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}:${v}`)
    .join(";");
}

function scoreFromDigest(
  digest: string,
  offset: number,
  min: number,
  max: number,
): number {
  const slice = digest.slice(offset, offset + 4);
  const intVal = Number.parseInt(slice, 16);
  const ratio = Number.isFinite(intVal) ? intVal / 0xffff : 0;
  return Math.round((min + ratio * (max - min)) * 100) / 100;
}

function buildVariantHtml(params: {
  model: string;
  archetype: LayoutArchetype;
  prompt: string;
  tokens: string;
  iframeCsp: string;
}): string {
  const safePrompt = escapeHtml(params.prompt);
  const safeModel = escapeHtml(params.model);
  const safeTokens = escapeHtml(params.tokens);
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${escapeHtml(params.iframeCsp)}">`,
    `<title>${safeArchetypeLabel(params.archetype)} - ${safeModel}</title>`,
    "<style>",
    `:root{--surface:#ffffff;--ink:#111827;--accent:#2563eb;${safeTokens ? `/* ${safeTokens} */` : ""}}`,
    "body{margin:0;font-family:system-ui,sans-serif;background:var(--surface);color:var(--ink);}",
    ".shell{padding:1.5rem;display:grid;gap:1rem;}",
    "</style>",
    "</head>",
    "<body>",
    `<main class="shell" data-archetype="${params.archetype}" data-model="${safeModel}">`,
    `<h1>${safeArchetypeLabel(params.archetype)}</h1>`,
    `<p>${safePrompt}</p>`,
    "</main>",
    "</body>",
    "</html>",
  ].join("");
}

function safeArchetypeLabel(archetype: LayoutArchetype): string {
  if (archetype === "bento-grid") return "Bento Grid";
  if (archetype === "editorial-split") return "Editorial Split";
  return "Minimal Card";
}

export function generateSpeculativeVariants(
  params: GenerateSpeculativeVariantsParams,
): SpeculativeRaceResult {
  const normalizedPrompt = params.prompt.trim();
  const promptSha256 = sha256Hex(normalizedPrompt);
  const serializedTokens = canonicalizeTokens(params.designTokens);
  const targetCount = Math.max(
    2,
    Math.min(params.maxVariants ?? 3, params.candidateModels.length, 5),
  );
  const selectedModels = params.candidateModels.slice(0, targetCount);
  const sandboxPolicy = params.iframeSandboxPolicy ?? "allow-scripts";
  const localIframeCsp = LOCAL_IFRAME_CSP_HEADER;

  const variants: SpeculativeVariant[] = selectedModels.map((model, index) => {
    const archetype = LAYOUT_ARCHETYPES[index % LAYOUT_ARCHETYPES.length];
    const seed = `${promptSha256}|${model}|${archetype}|${serializedTokens}|${params.smallModelDraftMode ? "draft" : "full"}`;
    const seedDigest = sha256Hex(seed);

    const accessibilityScore = scoreFromDigest(seedDigest, 0, 82, 99);
    const visualContrastScore = scoreFromDigest(seedDigest, 4, 80, 99);
    const overallScore =
      Math.round(
        (accessibilityScore * 0.55 + visualContrastScore * 0.45) * 100,
      ) / 100;

    const baselineTokenCost =
      1200 + (Number.parseInt(seedDigest.slice(8, 12), 16) % 401);
    const tokenCost = params.smallModelDraftMode
      ? Math.max(1, Math.round(baselineTokenCost * 0.35))
      : baselineTokenCost;

    const html = buildVariantHtml({
      model,
      archetype,
      prompt: normalizedPrompt,
      tokens: serializedTokens,
      iframeCsp: localIframeCsp,
    });

    const sha256 = sha256Hex(
      `${model}|${archetype}|${html}|${overallScore}|${tokenCost}`,
    );

    return {
      variantId: `var_${sha256.slice(0, 12)}`,
      model,
      archetype,
      html,
      iframeCsp: localIframeCsp,
      iframeSandboxPolicy: sandboxPolicy,
      accessibilityScore,
      visualContrastScore,
      overallScore,
      tokenCost,
      baselineTokenCost,
      sha256,
    };
  });

  const winner = [...variants].sort((a, b) => {
    if (b.overallScore !== a.overallScore)
      return b.overallScore - a.overallScore;
    if (b.accessibilityScore !== a.accessibilityScore) {
      return b.accessibilityScore - a.accessibilityScore;
    }
    return a.variantId.localeCompare(b.variantId);
  })[0];

  const totalBaselineTokens = variants.reduce(
    (sum, v) => sum + v.baselineTokenCost,
    0,
  );
  const totalActualTokens = variants.reduce((sum, v) => sum + v.tokenCost, 0);
  const tokenSavingsPct =
    totalBaselineTokens > 0
      ? Math.round(
          ((totalBaselineTokens - totalActualTokens) / totalBaselineTokens) *
            10000,
        ) / 100
      : 0;

  const raceSha256 = sha256Hex(
    [
      promptSha256,
      winner.model,
      String(params.smallModelDraftMode),
      ...variants.map((v) => v.sha256).sort(),
    ].join("|"),
  );

  return {
    promptSha256,
    raceSha256,
    variants,
    winner,
    localIframeCsp,
    tokenSavingsPct,
    draftModeUsed: params.smallModelDraftMode,
  };
}
