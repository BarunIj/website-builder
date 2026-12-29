import { createHash, randomUUID } from "node:crypto";
import {
  COLD_START_SLA_MS,
  F42_FEATURE_ID,
  F42_ROUTE,
  type NetworkPolicy,
  type SandboxRuntime,
} from "./hybrid_sandbox_runner_schema";

export function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

export interface CloudEventEnvelope<TData = unknown> {
  specversion: "1.0";
  id: string;
  source: string;
  type: string;
  subject?: string;
  time: string;
  datacontenttype: "application/json";
  data: TData;
}

export interface BuildCloudEventParams<TData = unknown> {
  type: string;
  source?: string;
  subject?: string;
  id?: string;
  time?: string;
  data: TData;
}

export function buildCloudEvent<TData = unknown>(
  params: BuildCloudEventParams<TData>,
): CloudEventEnvelope<TData> {
  return {
    specversion: "1.0",
    id: params.id ?? randomUUID(),
    source: params.source ?? `${F42_ROUTE}/${F42_FEATURE_ID.toLowerCase()}`,
    type: params.type,
    ...(params.subject ? { subject: params.subject } : {}),
    time: params.time ?? new Date().toISOString(),
    datacontenttype: "application/json",
    data: params.data,
  };
}

export interface RuntimeSelectionOptions {
  dockerAvailable?: boolean;
  podmanAvailable?: boolean;
  simulateNoDocker?: boolean;
  simulateNoPodman?: boolean;
}

export interface RuntimeSelectionResult {
  runtime: SandboxRuntime;
  fallbackUsed: boolean;
  coldStartSlaMs: typeof COLD_START_SLA_MS;
}

export function selectRuntimeWithFallback(
  preferred: SandboxRuntime,
  options: RuntimeSelectionOptions = {},
): RuntimeSelectionResult {
  const dockerAvailable =
    options.simulateNoDocker === true
      ? false
      : (options.dockerAvailable ?? true);
  const podmanAvailable =
    options.simulateNoPodman === true
      ? false
      : (options.podmanAvailable ?? true);

  if (preferred === "docker" && !dockerAvailable) {
    return {
      runtime: "webcontainer",
      fallbackUsed: true,
      coldStartSlaMs: COLD_START_SLA_MS,
    };
  }

  if (preferred === "podman" && !podmanAvailable) {
    return {
      runtime: "webcontainer",
      fallbackUsed: true,
      coldStartSlaMs: COLD_START_SLA_MS,
    };
  }

  return {
    runtime: preferred,
    fallbackUsed: false,
    coldStartSlaMs: COLD_START_SLA_MS,
  };
}

export interface ColdStartSlaEvaluation {
  coldStartMs: number;
  slaMs: number;
  passed: boolean;
  deltaMs: number;
}

export function evaluateColdStartSla(
  coldStartMs: number,
  slaMs: number = COLD_START_SLA_MS,
): ColdStartSlaEvaluation {
  const normalizedMs = Math.max(0, coldStartMs);
  return {
    coldStartMs: normalizedMs,
    slaMs,
    passed: normalizedMs < slaMs,
    deltaMs: slaMs - normalizedMs,
  };
}

export function isNetworkPolicyIsolated(policy: NetworkPolicy): boolean {
  return (
    policy === "isolated" ||
    policy === "loopback-only" ||
    policy === "air-gapped"
  );
}

export type CircuitBreakerState = "closed" | "open" | "half-open";

export class CircuitBreakerOpenError extends Error {
  public readonly tenantId: string;
  public readonly statusCode = 503;

  constructor(tenantId: string, retryAfterMs: number) {
    super(
      `Sandbox circuit breaker is OPEN for tenant "${tenantId}". Retry after ${Math.ceil(retryAfterMs / 1000)}s.`,
    );
    this.name = "CircuitBreakerOpenError";
    this.tenantId = tenantId;
  }
}

interface TenantCircuitRecord {
  failures: number;
  state: CircuitBreakerState;
  openedAt: number | null;
}

export class TenantCircuitBreaker {
  public readonly failureThreshold: number;
  public readonly resetTimeoutMs: number;
  private readonly records = new Map<string, TenantCircuitRecord>();

  constructor(failureThreshold: number = 5, resetTimeoutMs: number = 30_000) {
    this.failureThreshold = failureThreshold;
    this.resetTimeoutMs = resetTimeoutMs;
  }

  private getOrCreate(tenantId: string): TenantCircuitRecord {
    let record = this.records.get(tenantId);
    if (!record) {
      record = { failures: 0, state: "closed", openedAt: null };
      this.records.set(tenantId, record);
    }
    return record;
  }

  public getState(
    tenantId: string,
    now: number = Date.now(),
  ): CircuitBreakerState {
    const record = this.getOrCreate(tenantId);
    if (
      record.state === "open" &&
      record.openedAt !== null &&
      now - record.openedAt >= this.resetTimeoutMs
    ) {
      record.state = "half-open";
    }
    return record.state;
  }

  public canExecute(tenantId: string, now: number = Date.now()): boolean {
    const state = this.getState(tenantId, now);
    return state !== "open";
  }

  public getRetryAfterMs(tenantId: string, now: number = Date.now()): number {
    const record = this.getOrCreate(tenantId);
    if (record.state !== "open" || record.openedAt === null) {
      return 0;
    }
    return Math.max(0, this.resetTimeoutMs - (now - record.openedAt));
  }

  public recordSuccess(tenantId: string): void {
    const record = this.getOrCreate(tenantId);
    record.failures = 0;
    record.state = "closed";
    record.openedAt = null;
  }

  public recordFailure(
    tenantId: string,
    now: number = Date.now(),
  ): CircuitBreakerState {
    const record = this.getOrCreate(tenantId);
    record.failures += 1;

    if (
      record.state === "half-open" ||
      record.failures >= this.failureThreshold
    ) {
      record.state = "open";
      record.openedAt = now;
    }

    return record.state;
  }

  public getFailureCount(tenantId: string): number {
    return this.getOrCreate(tenantId).failures;
  }

  public reset(tenantId?: string): void {
    if (tenantId) {
      this.records.delete(tenantId);
    } else {
      this.records.clear();
    }
  }
}
