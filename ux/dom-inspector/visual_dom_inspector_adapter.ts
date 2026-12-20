import { createHash } from "node:crypto";

export interface LocalPatchResult {
  patchedJsx: string;
  classesPatched: number;
  llmTokensUsed: 0;
  patchSha256: string;
  appliedClasses: string[];
}

const FONT_SIZE_RE = /^text-(?:xs|sm|base|lg|xl|[2-9]xl)$/;
const TEXT_ALIGN_RE = /^text-(?:left|center|right|justify|start|end)$/;
const FONT_WEIGHT_RE =
  /^font-(?:thin|extralight|light|normal|medium|semibold|bold|extrabold|black)$/;
const ROUNDED_BASE_RE = /^rounded(?:-(?:none|sm|md|lg|xl|2xl|3xl|full))?$/;
const ROUNDED_SIDE_RE =
  /^rounded-(t|r|b|l|tl|tr|br|bl|s|e|ss|se|es|ee)(?:-(?:none|sm|md|lg|xl|2xl|3xl|full))?$/;
const BORDER_WIDTH_RE = /^border(?:-(?:0|2|4|8))?$/;
const BORDER_STYLE_RE = /^border-(?:solid|dashed|dotted|double|hidden|none)$/;
const DISPLAY_SET = new Set([
  "block",
  "inline",
  "inline-block",
  "flex",
  "inline-flex",
  "grid",
  "inline-grid",
  "hidden",
]);

function splitVariantAndUtility(token: string): {
  variant: string;
  utility: string;
} {
  let bracketDepth = 0;
  let lastColonIndex = -1;

  for (let i = 0; i < token.length; i += 1) {
    const ch = token[i];
    if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]" && bracketDepth > 0) {
      bracketDepth -= 1;
    } else if (ch === ":" && bracketDepth === 0) {
      lastColonIndex = i;
    }
  }

  if (lastColonIndex === -1) {
    return { variant: "", utility: token };
  }

  return {
    variant: token.slice(0, lastColonIndex + 1),
    utility: token.slice(lastColonIndex + 1),
  };
}

function getUtilityGroup(utility: string): string {
  if (DISPLAY_SET.has(utility)) {
    return "display";
  }

  if (FONT_SIZE_RE.test(utility)) {
    return "text-size";
  }
  if (TEXT_ALIGN_RE.test(utility)) {
    return "text-align";
  }
  if (utility.startsWith("text-")) {
    return "text-color";
  }

  if (FONT_WEIGHT_RE.test(utility)) {
    return "font-weight";
  }

  const roundedSideMatch = ROUNDED_SIDE_RE.exec(utility);
  if (roundedSideMatch) {
    return `rounded-${roundedSideMatch[1]}`;
  }
  if (ROUNDED_BASE_RE.test(utility)) {
    return "rounded";
  }

  if (BORDER_WIDTH_RE.test(utility)) {
    return "border-width";
  }
  if (BORDER_STYLE_RE.test(utility)) {
    return "border-style";
  }
  if (utility.startsWith("border-")) {
    return "border-color";
  }

  const prefixes = [
    "px-",
    "py-",
    "pt-",
    "pr-",
    "pb-",
    "pl-",
    "ps-",
    "pe-",
    "p-",
    "mx-",
    "my-",
    "mt-",
    "mr-",
    "mb-",
    "ml-",
    "ms-",
    "me-",
    "m-",
    "bg-",
    "gap-x-",
    "gap-y-",
    "gap-",
    "space-x-",
    "space-y-",
    "w-",
    "h-",
    "min-w-",
    "max-w-",
    "min-h-",
    "max-h-",
    "opacity-",
    "shadow-",
    "z-",
    "leading-",
    "tracking-",
  ];

  for (const prefix of prefixes) {
    if (utility.startsWith(prefix)) {
      return prefix.slice(0, -1);
    }
  }

  if (utility === "shadow") {
    return "shadow";
  }

  return `exact:${utility}`;
}

export function getTailwindConflictGroup(token: string): string {
  const { variant, utility } = splitVariantAndUtility(token);
  return `${variant}${getUtilityGroup(utility)}`;
}

function mergeClassTokens(
  existingTokens: string[],
  overrideTokens: string[],
): string[] {
  const result = [...existingTokens];

  for (const override of overrideTokens) {
    const group = getTailwindConflictGroup(override);
    const existingIndex = result.findIndex(
      (token) => getTailwindConflictGroup(token) === group,
    );

    if (existingIndex !== -1) {
      result[existingIndex] = override;
      for (let i = result.length - 1; i > existingIndex; i -= 1) {
        if (getTailwindConflictGroup(result[i]) === group) {
          result.splice(i, 1);
        }
      }
    } else {
      result.push(override);
    }
  }

  return result;
}

export function patchTailwindClassesLocally(
  sourceJsx: string,
  classOverrides: string[],
): LocalPatchResult {
  const normalizedOverrides = classOverrides
    .flatMap((entry) => entry.trim().split(/\s+/))
    .filter((token) => token.length > 0);

  const classAttrRegex = /className\s*=\s*(["'])([^"']*)\1/;
  const match = classAttrRegex.exec(sourceJsx);

  let patchedJsx = sourceJsx;
  let appliedClasses: string[] = [];

  if (match) {
    const quote = match[1];
    const currentTokens = match[2]
      .trim()
      .split(/\s+/)
      .filter((token) => token.length > 0);
    const mergedTokens = mergeClassTokens(currentTokens, normalizedOverrides);
    appliedClasses = [...normalizedOverrides];
    const replacement = `className=${quote}${mergedTokens.join(" ")}${quote}`;
    patchedJsx =
      sourceJsx.slice(0, match.index) +
      replacement +
      sourceJsx.slice(match.index + match[0].length);
  } else if (normalizedOverrides.length > 0) {
    const openTagRegex = /<[A-Za-z][A-Za-z0-9._-]*(?:\s[^>]*?)?(\s*\/?>)/;
    const tagMatch = openTagRegex.exec(sourceJsx);
    if (tagMatch) {
      const insertPos =
        tagMatch.index + tagMatch[0].length - tagMatch[1].length;
      appliedClasses = [...normalizedOverrides];
      patchedJsx =
        sourceJsx.slice(0, insertPos) +
        ` className="${normalizedOverrides.join(" ")}"` +
        sourceJsx.slice(insertPos);
    }
  }

  const patchSha256 = createHash("sha256").update(patchedJsx).digest("hex");

  return {
    patchedJsx,
    classesPatched: appliedClasses.length,
    llmTokensUsed: 0,
    patchSha256,
    appliedClasses,
  };
}
