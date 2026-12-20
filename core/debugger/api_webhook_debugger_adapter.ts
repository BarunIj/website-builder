import crypto from "node:crypto";

export interface MaskedTraceOutput {
  maskedHeaders: Record<string, string>;
  maskedPayload: string;
  secretsMasked: number;
  autofixSuggestion: string | null;
  traceSha256: string;
}

const SENSITIVE_HEADER_RE =
  /^(authorization|x-api-key|cookie|set-cookie|stripe-signature|x-webhook-secret)$/i;

const SECRET_VALUE_PATTERNS: RegExp[] = [
  /Bearer\s+[A-Za-z0-9._\-~+/]+=*/gi,
  /\bsk_(?:live|test)_[A-Za-z0-9]{12,}\b/g,
  /\bwhsec_[A-Za-z0-9]{12,}\b/g,
  /\bghp_[A-Za-z0-9]{20,}\b/g,
  /\bAIza[0-9A-Za-z\-_]{20,}\b/g,
  /"(?:password|secret|token|apiKey|api_key)"\s*:\s*"[^"]+"/gi,
];

export function scrubAndAnalyzeTrace(params: {
  method: string;
  routePath: string;
  statusCode: number;
  headers: Record<string, string>;
  payloadText: string;
  errorMessage?: string;
  enableR38Autofix: boolean;
}): MaskedTraceOutput {
  let secretsMasked = 0;
  const maskedHeaders: Record<string, string> = {};

  for (const [key, val] of Object.entries(params.headers)) {
    if (SENSITIVE_HEADER_RE.test(key)) {
      maskedHeaders[key] = "[REDACTED]";
      secretsMasked += 1;
    } else {
      maskedHeaders[key] = val;
    }
  }

  let maskedPayload = params.payloadText;
  for (const re of SECRET_VALUE_PATTERNS) {
    re.lastIndex = 0;
    const matches = maskedPayload.match(re);
    if (matches) {
      secretsMasked += matches.length;
      maskedPayload = maskedPayload.replace(re, "[REDACTED]");
    }
  }

  let autofixSuggestion: string | null = null;
  if (params.enableR38Autofix && params.statusCode >= 500) {
    const errCtx = params.errorMessage
      ? `Root error: ${params.errorMessage.slice(0, 180)}`
      : `Unhandled ${params.statusCode} on ${params.method} ${params.routePath}`;
    autofixSuggestion = `R38-Autofix: Wrap ${params.method} ${params.routePath} handler in Zod validation + typed error boundary. (${errCtx})`;
  }

  const traceSha256 = crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        method: params.method,
        routePath: params.routePath,
        statusCode: params.statusCode,
        maskedHeaders,
        maskedPayload,
      }),
    )
    .digest("hex");

  return {
    maskedHeaders,
    maskedPayload,
    secretsMasked,
    autofixSuggestion,
    traceSha256,
  };
}
