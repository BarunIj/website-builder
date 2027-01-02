import crypto from "node:crypto";
import type {
  ApiEndpointSpec,
  SdkTargetLanguage,
} from "./frozen_v1_0_openapi_grpc_typed_client_sdks_schema";

export const F16_CONTRACT = "internal.core.v1" as const;

export class SdkScopeGrantError extends Error {
  readonly code = "SDK_SCOPE_DENIED";

  constructor(
    public readonly operationId: string,
    public readonly missingScopes: readonly string[],
  ) {
    super(
      `API key grant missing required scopes for ${operationId}: ${missingScopes.join(", ")}`,
    );
    this.name = "SdkScopeGrantError";
  }
}

export interface GeneratedSdkBundle {
  contract: typeof F16_CONTRACT;
  contractVersion: string;
  serviceName: string;
  freezeSha256: string;
  openApiSpec: Record<string, unknown>;
  artifacts: Record<string, string>;
  endpointCount: number;
}

function toTsType(t: "string" | "number" | "boolean" | "object"): string {
  if (t === "object") return "Record<string, unknown>";
  return t;
}

function toProtoType(t: "string" | "number" | "boolean" | "object"): string {
  if (t === "number") return "double";
  if (t === "boolean") return "bool";
  if (t === "object") return "string";
  return "string";
}

function toPascalCase(name: string): string {
  return name
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
}

/**
 * Validates that every endpoint's requiredScopes are covered by grantedScopes.
 */
export function validateApiKeyGrants(
  endpoints: readonly ApiEndpointSpec[],
  grantedScopes: readonly string[],
): { valid: boolean; missingByOp: Record<string, string[]> } {
  const granted = new Set(grantedScopes);
  const missingByOp: Record<string, string[]> = {};
  for (const ep of endpoints) {
    const missing = ep.requiredScopes.filter(
      (s) => !granted.has(s) && !granted.has("*"),
    );
    if (missing.length > 0) {
      missingByOp[ep.operationId] = missing;
    }
  }
  return { valid: Object.keys(missingByOp).length === 0, missingByOp };
}

/**
 * Builds a deterministic OpenAPI 3.1.0 specification object.
 */
export function buildOpenApi31Spec(params: {
  serviceName: string;
  contractVersion: string;
  endpoints: readonly ApiEndpointSpec[];
}): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const ep of params.endpoints) {
    const methodLower = ep.method.toLowerCase();
    if (!paths[ep.path]) {
      paths[ep.path] = {};
    }
    const reqProps: Record<string, { type: string }> = {};
    for (const [k, v] of Object.entries(ep.requestFields)) {
      reqProps[k] = { type: v };
    }
    const resProps: Record<string, { type: string }> = {};
    for (const [k, v] of Object.entries(ep.responseFields)) {
      resProps[k] = { type: v };
    }
    paths[ep.path][methodLower] = {
      operationId: ep.operationId,
      summary: ep.summary,
      security: [{ ApiKeyAuth: [] }],
      "x-required-scopes": ep.requiredScopes,
      ...(Object.keys(reqProps).length > 0
        ? {
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: { type: "object", properties: reqProps },
                },
              },
            },
          }
        : {}),
      responses: {
        "200": {
          description: "OK",
          content: {
            "application/json": {
              schema: { type: "object", properties: resProps },
            },
          },
        },
      },
    };
  }

  return {
    openapi: "3.1.0",
    info: {
      title: `${params.serviceName} Frozen API`,
      version: params.contractVersion,
    },
    components: {
      securitySchemes: {
        ApiKeyAuth: { type: "apiKey", in: "header", name: "x-api-key" },
      },
    },
    paths,
  };
}

/**
 * Generates typed client SDK source code for the requested target language.
 */
export function generateTypedClientSource(params: {
  serviceName: string;
  contractVersion: string;
  targetLanguage: SdkTargetLanguage;
  endpoints: readonly ApiEndpointSpec[];
}): string {
  const className = `${toPascalCase(params.serviceName)}Client`;

  if (params.targetLanguage === "grpc_proto3") {
    const lines: string[] = [
      'syntax = "proto3";',
      `package ${params.serviceName.replace(/-/g, "_")}.${params.contractVersion.replace(/\./g, "_")};`,
      "",
      `service ${toPascalCase(params.serviceName)}Service {`,
    ];
    for (const ep of params.endpoints) {
      const op = toPascalCase(ep.operationId);
      lines.push(`  rpc ${op} (${op}Request) returns (${op}Response);`);
    }
    lines.push("}");
    for (const ep of params.endpoints) {
      const op = toPascalCase(ep.operationId);
      lines.push("", `message ${op}Request {`);
      Object.entries(ep.requestFields).forEach(([k, v], idx) => {
        lines.push(`  ${toProtoType(v)} ${k} = ${idx + 1};`);
      });
      lines.push("}", `message ${op}Response {`);
      Object.entries(ep.responseFields).forEach(([k, v], idx) => {
        lines.push(`  ${toProtoType(v)} ${k} = ${idx + 1};`);
      });
      lines.push("}");
    }
    return lines.join("\n");
  }

  if (params.targetLanguage === "python") {
    const lines: string[] = [
      `# Frozen SDK ${params.serviceName} ${params.contractVersion}`,
      `class ${className}:`,
      "    def __init__(self, base_url: str, api_key: str) -> None:",
      "        self.base_url = base_url.rstrip('/')",
      "        self.api_key = api_key",
    ];
    for (const ep of params.endpoints) {
      lines.push(
        `    def ${ep.operationId}(self, payload: dict | None = None) -> dict:`,
        `        return {"method": "${ep.method}", "path": "${ep.path}", "payload": payload or {}}`,
      );
    }
    return lines.join("\n");
  }

  if (params.targetLanguage === "go") {
    const lines: string[] = [
      `// Frozen SDK ${params.serviceName} ${params.contractVersion}`,
      `package ${params.serviceName.replace(/[^a-zA-Z0-9]/g, "").toLowerCase()}`,
      `type ${className} struct { BaseURL string; APIKey string }`,
    ];
    for (const ep of params.endpoints) {
      lines.push(
        `func (c *${className}) ${toPascalCase(ep.operationId)}() string { return "${ep.method} ${ep.path}" }`,
      );
    }
    return lines.join("\n");
  }

  // Default: TypeScript typed client SDK
  const lines: string[] = [
    `// Frozen Typed Client SDK: ${params.serviceName} (${params.contractVersion})`,
    `export class ${className} {`,
    "  constructor(private readonly baseUrl: string, private readonly apiKey: string) {}",
  ];
  for (const ep of params.endpoints) {
    const reqShape = Object.entries(ep.requestFields)
      .map(([k, v]) => `${k}: ${toTsType(v)}`)
      .join("; ");
    const resShape = Object.entries(ep.responseFields)
      .map(([k, v]) => `${k}: ${toTsType(v)}`)
      .join("; ");
    const argSig = reqShape ? `input: { ${reqShape} }` : "";
    lines.push(
      `  async ${ep.operationId}(${argSig}): Promise<{ ${resShape || "ok: boolean"} }> {`,
      `    const res = await fetch(\`\${this.baseUrl}${ep.path}\`, {`,
      `      method: "${ep.method}",`,
      '      headers: { "Content-Type": "application/json", "x-api-key": this.apiKey },',
      ...(reqShape ? ["      body: JSON.stringify(input),"] : []),
      '      redirect: "error",',
      "    });",
      '    if (!res.ok) throw new Error("HTTP " + res.status);',
      `    return (await res.json()) as { ${resShape || "ok: boolean"} };`,
      "  }",
    );
  }
  lines.push("}");
  return lines.join("\n");
}

/**
 * Compiles OpenAPI 3.1 + target SDK bundles and computes a canonical SHA-256 freeze hash.
 */
export function compileFrozenSdkBundle(params: {
  serviceName: string;
  contractVersion: string;
  targetLanguages: readonly SdkTargetLanguage[];
  endpoints: readonly ApiEndpointSpec[];
  grantedScopes: readonly string[];
}): GeneratedSdkBundle {
  const grantCheck = validateApiKeyGrants(
    params.endpoints,
    params.grantedScopes,
  );
  if (!grantCheck.valid) {
    const firstOp = Object.keys(grantCheck.missingByOp)[0];
    throw new SdkScopeGrantError(firstOp, grantCheck.missingByOp[firstOp]);
  }

  const openApiSpec = buildOpenApi31Spec({
    serviceName: params.serviceName,
    contractVersion: params.contractVersion,
    endpoints: params.endpoints,
  });

  const artifacts: Record<string, string> = {};
  for (const lang of params.targetLanguages) {
    artifacts[lang] = generateTypedClientSource({
      serviceName: params.serviceName,
      contractVersion: params.contractVersion,
      targetLanguage: lang,
      endpoints: params.endpoints,
    });
  }

  const canonical = JSON.stringify({
    contract: F16_CONTRACT,
    contractVersion: params.contractVersion,
    serviceName: params.serviceName,
    openApiSpec,
    artifacts,
  });
  const freezeSha256 = crypto
    .createHash("sha256")
    .update(canonical, "utf8")
    .digest("hex");

  return {
    contract: F16_CONTRACT,
    contractVersion: params.contractVersion,
    serviceName: params.serviceName,
    freezeSha256,
    openApiSpec,
    artifacts,
    endpointCount: params.endpoints.length,
  };
}
