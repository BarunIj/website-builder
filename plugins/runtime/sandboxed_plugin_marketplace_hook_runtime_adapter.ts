import crypto from "node:crypto";
import vm from "node:vm";

export class CapabilityDeniedError extends Error {
  readonly code = "CAPABILITY_DENIED";
  readonly statusCode = 403;

  constructor(
    public readonly requiredCapability: string,
    public readonly grantedCapabilities: readonly string[],
  ) {
    super(
      `Plugin capability denied: required "${requiredCapability}", granted [${grantedCapabilities.join(", ")}].`,
    );
    this.name = "CapabilityDeniedError";
  }
}

export class ManifestSignatureError extends Error {
  readonly code = "MANIFEST_SIGNATURE_INVALID";
  readonly statusCode = 403;

  constructor(message = "Invalid plugin manifest HMAC-SHA256 signature.") {
    super(message);
    this.name = "ManifestSignatureError";
  }
}

export interface PluginManifestPayload {
  pluginSlug: string;
  version: string;
  capabilities: readonly string[];
  codeSource: string;
}

export function canonicalManifestPayload(
  manifest: PluginManifestPayload,
): string {
  const sortedCapabilities = [...manifest.capabilities].sort();
  return JSON.stringify({
    capabilities: sortedCapabilities,
    codeSource: manifest.codeSource,
    pluginSlug: manifest.pluginSlug,
    version: manifest.version,
  });
}

export function signPluginManifest(
  manifest: PluginManifestPayload,
  secret: string,
): string {
  const canonical = canonicalManifestPayload(manifest);
  return crypto
    .createHmac("sha256", secret)
    .update(canonical, "utf8")
    .digest("hex");
}

export function verifyPluginManifest(
  manifest: PluginManifestPayload,
  signatureHex: string,
  secret: string,
): boolean {
  if (!/^[0-9a-fA-F]{64}$/.test(signatureHex)) {
    return false;
  }
  const expectedHex = signPluginManifest(manifest, secret);
  const actualBuf = Buffer.from(expectedHex, "hex");
  const providedBuf = Buffer.from(signatureHex, "hex");
  if (actualBuf.length !== providedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, providedBuf);
}

export function assertCapabilityGranted(
  requiredCapability: string,
  grantedCapabilities: readonly string[],
): void {
  if (!grantedCapabilities.includes(requiredCapability)) {
    throw new CapabilityDeniedError(requiredCapability, grantedCapabilities);
  }
}

export function computeOutputSha256(output: unknown): string {
  const serialized = JSON.stringify(output ?? null);
  return crypto.createHash("sha256").update(serialized, "utf8").digest("hex");
}

export interface ExecuteSandboxedHookParams {
  codeSource: string;
  hookName: string;
  requiredCapability: string;
  grantedCapabilities: readonly string[];
  context: Record<string, unknown>;
  maxExecMs?: number;
}

export interface ExecuteSandboxedHookResult {
  result: unknown;
  durationMs: number;
  outputSha256: string;
}

export function executeSandboxedHook(
  params: ExecuteSandboxedHookParams,
): ExecuteSandboxedHookResult {
  assertCapabilityGranted(
    params.requiredCapability,
    params.grantedCapabilities,
  );

  const timeoutMs = params.maxExecMs ?? 20;
  const started = performance.now();

  const sandbox = Object.create(null) as Record<string, unknown>;
  sandbox.hookName = params.hookName;
  sandbox.context = JSON.parse(JSON.stringify(params.context ?? {}));
  sandbox.result = undefined;
  sandbox.process = undefined;
  sandbox.require = undefined;
  sandbox.fs = undefined;
  sandbox.module = undefined;
  sandbox.exports = undefined;
  sandbox.Buffer = undefined;
  sandbox.global = undefined;
  sandbox.globalThis = undefined;

  const vmContext = vm.createContext(sandbox, {
    name: `f32-plugin-hook:${params.hookName}`,
    codeGeneration: {
      strings: false,
      wasm: false,
    },
  });

  const wrappedSource = `(function () {\n"use strict";\n${params.codeSource}\n})();`;
  const script = new vm.Script(wrappedSource, {
    filename: `plugin-hook-${params.hookName}.vm.js`,
  });

  const rawOutput = script.runInContext(vmContext, {
    timeout: timeoutMs,
    breakOnSigint: true,
  });

  const resolvedOutput = rawOutput !== undefined ? rawOutput : sandbox.result;
  const normalizedResult =
    resolvedOutput === undefined
      ? null
      : JSON.parse(JSON.stringify(resolvedOutput));
  const durationMs = Math.max(0, Math.round(performance.now() - started));
  const outputSha256 = computeOutputSha256(normalizedResult);

  return {
    result: normalizedResult,
    durationMs,
    outputSha256,
  };
}
