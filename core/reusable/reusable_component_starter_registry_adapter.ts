import { performance } from "node:perf_hooks";
import vm from "node:vm";
import { sha256Checksum } from "../../src/server/prod/runtime_primitives";
import type {
  AbiLensTranslationResult,
  AbiV1ComponentNode,
  AbiV2ComponentNode,
  IsolateExecutionResult,
  IsolateLifecycleHook,
  ReusableRegistryAbiVersion,
  ReusableRegistryCapability,
  ReusableRegistryCreateInput,
} from "./reusable_component_starter_registry_schema";

const FORBIDDEN_HOST_ESCAPE_PATTERNS: ReadonlyArray<{
  token: string;
  pattern: RegExp;
}> = [
  { token: "child_process", pattern: /\bchild_process\b/ },
  { token: "process.exit", pattern: /\bprocess\s*\.\s*exit\b/ },
  { token: "process.binding", pattern: /\bprocess\s*\.\s*binding\b/ },
  { token: "process.dlopen", pattern: /\bprocess\s*\.\s*dlopen\b/ },
  { token: "node:child_process", pattern: /node:child_process/ },
  { token: "node:fs", pattern: /node:fs\b/ },
  { token: "node:vm", pattern: /node:vm\b/ },
  {
    token: "require(fs)",
    pattern: /\brequire\s*\(\s*["'](?:node:)?fs["']\s*\)/,
  },
  {
    token: "require(child_process)",
    pattern: /\brequire\s*\(\s*["'](?:node:)?child_process["']\s*\)/,
  },
];

export class SandboxPolicyViolationError extends Error {
  readonly code = "SANDBOX_POLICY_VIOLATION" as const;

  constructor(public readonly violationToken: string) {
    super(
      `SANDBOX_POLICY_VIOLATION: forbidden host escape token "${violationToken}" detected in bundleSource.`,
    );
    this.name = "SandboxPolicyViolationError";
  }
}

export class RegistryIsolateUnavailableError extends Error {
  readonly code = "OWN13_REGISTRY_ISOLATE_UNAVAILABLE" as const;

  constructor(
    message = "OWN13_REGISTRY_ISOLATE_UNAVAILABLE: reusable component registry isolate is currently unavailable.",
  ) {
    super(message);
    this.name = "RegistryIsolateUnavailableError";
  }
}

export function isSandboxPolicyViolationError(
  error: unknown,
): error is SandboxPolicyViolationError {
  if (error instanceof SandboxPolicyViolationError) {
    return true;
  }
  if (typeof error === "object" && error !== null && "code" in error) {
    return (error as { code?: unknown }).code === "SANDBOX_POLICY_VIOLATION";
  }
  return (
    error instanceof Error && error.message.includes("SANDBOX_POLICY_VIOLATION")
  );
}

export function assertSandboxPolicy(bundleSource: string): void {
  for (const rule of FORBIDDEN_HOST_ESCAPE_PATTERNS) {
    if (rule.pattern.test(bundleSource)) {
      throw new SandboxPolicyViolationError(rule.token);
    }
  }
}

export function computeAbiLensChecksum(params: {
  packageName: string;
  semver: string;
  abiVersion: ReusableRegistryAbiVersion;
  capabilities: readonly ReusableRegistryCapability[];
  cpuQuotaMs: number;
  memoryQuotaMb: number;
}): string {
  const normalizedCapabilities = Array.from(
    new Set(params.capabilities),
  ).sort();
  return sha256Checksum({
    lensSchema: "r36-f08-abi-lens-v1",
    packageName: params.packageName,
    semver: params.semver,
    abiVersion: params.abiVersion,
    capabilities: normalizedCapabilities,
    cpuQuotaMs: params.cpuQuotaMs,
    memoryQuotaMb: params.memoryQuotaMb,
  });
}

function cloneJsonSafe<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

export function isAbiV1ComponentNode(
  value: unknown,
): value is AbiV1ComponentNode {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.tag === "string" &&
    typeof obj.attrs === "object" &&
    obj.attrs !== null &&
    !Array.isArray(obj.attrs) &&
    Array.isArray(obj.children)
  );
}

export function isAbiV2ComponentNode(
  value: unknown,
): value is AbiV2ComponentNode {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    obj.abi === "v2" &&
    typeof obj.nodeType === "string" &&
    typeof obj.properties === "object" &&
    obj.properties !== null &&
    !Array.isArray(obj.properties) &&
    Array.isArray(obj.slots)
  );
}

function convertV1NodeToV2(node: AbiV1ComponentNode): AbiV2ComponentNode {
  return {
    nodeType: node.tag,
    properties: cloneJsonSafe(node.attrs),
    slots: node.children.map((child) =>
      isAbiV1ComponentNode(child)
        ? convertV1NodeToV2(child)
        : cloneJsonSafe(child),
    ),
    abi: "v2",
  };
}

function convertV2NodeToV1(node: AbiV2ComponentNode): AbiV1ComponentNode {
  return {
    tag: node.nodeType,
    attrs: cloneJsonSafe(node.properties),
    children: node.slots.map((slot) =>
      isAbiV2ComponentNode(slot)
        ? convertV2NodeToV1(slot)
        : cloneJsonSafe(slot),
    ),
  };
}

export function translateAbiV1ToV2(
  input: AbiV1ComponentNode,
): AbiLensTranslationResult<AbiV2ComponentNode> {
  const sourceDigest = sha256Checksum(input);
  const translated = convertV1NodeToV2(input);
  const translatedDigest = sha256Checksum(translated);
  const roundtrip = convertV2NodeToV1(translated);
  const roundtripDigest = sha256Checksum(roundtrip);
  return {
    sourceAbi: "v1",
    targetAbi: "v2",
    translated,
    sourceDigest,
    translatedDigest,
    roundtripDigest,
    roundtripVerified: sourceDigest === roundtripDigest,
  };
}

export function translateAbiV2ToV1(
  input: AbiV2ComponentNode,
): AbiLensTranslationResult<AbiV1ComponentNode> {
  const sourceDigest = sha256Checksum(input);
  const translated = convertV2NodeToV1(input);
  const translatedDigest = sha256Checksum(translated);
  const roundtrip = convertV1NodeToV2(translated);
  const roundtripDigest = sha256Checksum(roundtrip);
  return {
    sourceAbi: "v2",
    targetAbi: "v1",
    translated,
    sourceDigest,
    translatedDigest,
    roundtripDigest,
    roundtripVerified: sourceDigest === roundtripDigest,
  };
}

export interface IsolateHostContext {
  domSnapshot?: Record<string, unknown>;
  designTokens?: Record<string, string>;
  initialState?: Record<string, unknown>;
  initialStorage?: Record<string, string>;
}

export interface ExecuteInIsolateParams {
  bundleSource: string;
  capabilities: readonly ReusableRegistryCapability[];
  cpuQuotaMs: number;
  abiVersion?: ReusableRegistryAbiVersion;
  props?: Record<string, unknown>;
  hostContext?: IsolateHostContext;
}

function buildCapabilityGatedHost(
  capabilities: readonly ReusableRegistryCapability[],
  hostContext?: IsolateHostContext,
): Readonly<Record<string, unknown>> {
  const granted = new Set<ReusableRegistryCapability>(capabilities);
  const host = Object.create(null) as Record<string, unknown>;

  if (granted.has("dom-read")) {
    const domSnapshot: Record<string, unknown> = cloneJsonSafe(
      hostContext?.domSnapshot ?? {
        root: "main",
        nodeCount: 1,
      },
    );
    host.readDom = (selector?: string): unknown => {
      if (typeof selector === "string" && selector.length > 0) {
        return Object.prototype.hasOwnProperty.call(domSnapshot, selector)
          ? cloneJsonSafe(domSnapshot[selector])
          : null;
      }
      return cloneJsonSafe(domSnapshot);
    };
  }

  if (granted.has("design-tokens")) {
    const designTokens: Record<string, string> = {
      "color-primary": "#0f172a",
      "color-accent": "#2563eb",
      "font-sans": "Inter, system-ui, sans-serif",
      ...hostContext?.designTokens,
    };
    host.readTokens = (tokenName?: string): unknown => {
      if (typeof tokenName === "string" && tokenName.length > 0) {
        return Object.prototype.hasOwnProperty.call(designTokens, tokenName)
          ? designTokens[tokenName]
          : null;
      }
      return { ...designTokens };
    };
  }

  if (granted.has("state-sync")) {
    const syncedState: Record<string, unknown> = cloneJsonSafe(
      hostContext?.initialState ?? {},
    );
    host.syncState = (
      patch?: Record<string, unknown>,
    ): Record<string, unknown> => {
      if (
        patch !== undefined &&
        patch !== null &&
        typeof patch === "object" &&
        !Array.isArray(patch)
      ) {
        for (const [key, value] of Object.entries(patch)) {
          if (
            key === "__proto__" ||
            key === "constructor" ||
            key === "prototype"
          ) {
            continue;
          }
          syncedState[key] = cloneJsonSafe(value);
        }
      }
      return cloneJsonSafe(syncedState);
    };
  }

  if (granted.has("storage-scoped")) {
    const storageStore: Record<string, string> = {
      ...hostContext?.initialStorage,
    };
    host.scopedStorage = Object.freeze({
      get: (key: string): string | null =>
        Object.prototype.hasOwnProperty.call(storageStore, key)
          ? (storageStore[key] ?? null)
          : null,
      set: (key: string, value: string): boolean => {
        if (
          typeof key !== "string" ||
          key === "__proto__" ||
          key === "constructor" ||
          key === "prototype"
        ) {
          return false;
        }
        storageStore[key] = String(value);
        return true;
      },
      delete: (key: string): boolean => {
        if (!Object.prototype.hasOwnProperty.call(storageStore, key)) {
          return false;
        }
        delete storageStore[key];
        return true;
      },
      keys: (): string[] => Object.keys(storageStore).sort(),
    });
  }

  return Object.freeze(host);
}

function normalizeVmOutput(raw: unknown): unknown {
  if (raw === undefined) {
    return null;
  }
  try {
    return JSON.parse(JSON.stringify(raw)) as unknown;
  } catch {
    return String(raw);
  }
}

export function executeInIsolate(
  params: ExecuteInIsolateParams,
): IsolateExecutionResult {
  assertSandboxPolicy(params.bundleSource);

  const abiVersion: ReusableRegistryAbiVersion = params.abiVersion ?? "v1";
  const safeQuotaMs = Math.max(
    5,
    Math.min(5000, Math.floor(params.cpuQuotaMs)),
  );
  const lifecycleTrace: IsolateLifecycleHook[] = [];

  const coldStartBegin = performance.now();
  const sandbox = Object.create(null) as Record<string, unknown>;
  const host = buildCapabilityGatedHost(
    params.capabilities,
    params.hostContext,
  );
  const frozenProps = Object.freeze(cloneJsonSafe(params.props ?? {}));

  sandbox.__host = host;
  sandbox.__props = frozenProps;
  sandbox.__trace = (hook: IsolateLifecycleHook): void => {
    lifecycleTrace.push(hook);
  };
  sandbox.process = undefined;
  sandbox.require = undefined;
  sandbox.Buffer = undefined;

  const context = vm.createContext(sandbox, {
    codeGeneration: {
      strings: false,
      wasm: false,
    },
  });
  const coldStartMs = Number((performance.now() - coldStartBegin).toFixed(3));

  const wrappedSource = `(function(__host, __props, __trace, process, require, globalThis, Buffer, Function, global) {
  "use strict";
  const host = __host;
  const props = __props;
  const hooks = Object.create(null);
  const __evalResult = (function() {
${params.bundleSource}
    const __resolved = {
      onInit:
        typeof onInit === "function"
          ? onInit
          : typeof hooks.onInit === "function"
            ? hooks.onInit
            : typeof plugin === "object" && plugin !== null && typeof plugin.onInit === "function"
              ? plugin.onInit
              : null,
      onRender:
        typeof onRender === "function"
          ? onRender
          : typeof hooks.onRender === "function"
            ? hooks.onRender
            : typeof plugin === "object" && plugin !== null && typeof plugin.onRender === "function"
              ? plugin.onRender
              : null,
      onDispose:
        typeof onDispose === "function"
          ? onDispose
          : typeof hooks.onDispose === "function"
            ? hooks.onDispose
            : typeof plugin === "object" && plugin !== null && typeof plugin.onDispose === "function"
              ? plugin.onDispose
              : null,
    };
    return {
      __isLifecycleBundle: true,
      __hasHooks: Boolean(__resolved.onInit || __resolved.onRender || __resolved.onDispose),
      __resolved,
    };
  })();
  if (__evalResult && typeof __evalResult === "object" && __evalResult.__isLifecycleBundle) {
    if (!__evalResult.__hasHooks) {
      return undefined;
    }
    const __ctx = Object.freeze({ host, props });
    let __output = undefined;
    if (__evalResult.__resolved.onInit) {
      __trace("onInit");
      __evalResult.__resolved.onInit(__ctx);
    }
    if (__evalResult.__resolved.onRender) {
      __trace("onRender");
      __output = __evalResult.__resolved.onRender(__ctx);
    }
    if (__evalResult.__resolved.onDispose) {
      __trace("onDispose");
      __evalResult.__resolved.onDispose(__ctx);
    }
    return __output;
  }
  return __evalResult;
})(__host, __props, __trace, undefined, undefined, undefined, undefined, undefined, undefined);`;

  const execBegin = performance.now();
  try {
    const rawOutput = vm.runInContext(wrappedSource, context, {
      timeout: safeQuotaMs,
      displayErrors: true,
    });
    const executionMs = Number((performance.now() - execBegin).toFixed(3));
    return {
      coldStartMs,
      executionMs,
      lifecycleTrace,
      output: normalizeVmOutput(rawOutput),
      crashed: false,
      abiVersion,
    };
  } catch (error) {
    const executionMs = Number((performance.now() - execBegin).toFixed(3));
    const crashReason = error instanceof Error ? error.message : String(error);
    return {
      coldStartMs,
      executionMs,
      lifecycleTrace,
      output: null,
      crashed: true,
      crashReason,
      abiVersion,
    };
  }
}

export interface CompiledRegistryArtifact {
  packageName: string;
  semver: string;
  abiVersion: ReusableRegistryAbiVersion;
  capabilities: ReusableRegistryCapability[];
  cpuQuotaMs: number;
  memoryQuotaMb: number;
  bundleSource: string;
  bundleByteLength: number;
  bundleIntegrityDigest: string;
  abiLensChecksum: string;
  manifestChecksum: string;
}

export interface ReusableRegistryAdapter {
  validateAndCompile(
    input: ReusableRegistryCreateInput,
  ): CompiledRegistryArtifact;
}

export class DefaultReusableRegistryAdapter implements ReusableRegistryAdapter {
  validateAndCompile(
    input: ReusableRegistryCreateInput,
  ): CompiledRegistryArtifact {
    assertSandboxPolicy(input.bundleSource);

    if (input.simulateDegraded === true) {
      throw new RegistryIsolateUnavailableError();
    }

    const capabilities = Array.from(
      new Set(input.capabilities),
    ).sort() as ReusableRegistryCapability[];
    const bundleByteLength = Buffer.byteLength(input.bundleSource, "utf8");
    const bundleIntegrityDigest = sha256Checksum(input.bundleSource);
    const abiLensChecksum = computeAbiLensChecksum({
      packageName: input.packageName,
      semver: input.semver,
      abiVersion: input.abiVersion,
      capabilities,
      cpuQuotaMs: input.cpuQuotaMs,
      memoryQuotaMb: input.memoryQuotaMb,
    });
    const manifestChecksum = sha256Checksum({
      packageName: input.packageName,
      semver: input.semver,
      abiVersion: input.abiVersion,
      capabilities,
      cpuQuotaMs: input.cpuQuotaMs,
      memoryQuotaMb: input.memoryQuotaMb,
      bundleByteLength,
      bundleIntegrityDigest,
      abiLensChecksum,
    });

    return {
      packageName: input.packageName,
      semver: input.semver,
      abiVersion: input.abiVersion,
      capabilities,
      cpuQuotaMs: input.cpuQuotaMs,
      memoryQuotaMb: input.memoryQuotaMb,
      bundleSource: input.bundleSource,
      bundleByteLength,
      bundleIntegrityDigest,
      abiLensChecksum,
      manifestChecksum,
    };
  }
}
