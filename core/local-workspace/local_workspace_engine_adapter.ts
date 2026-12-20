import crypto from "node:crypto";
import {
  F41_BOOT_SLA_MS,
  F41_FEATURE_ID,
} from "./local_workspace_engine_schema";

export interface CloudEventEnvelope<T = Record<string, unknown>> {
  specversion: "1.0";
  id: string;
  source: string;
  type: string;
  subject: string;
  time: string;
  datacontenttype: "application/json";
  data: T;
}

export function sha256Hex(value: string | Buffer): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export function buildCloudEvent<T = Record<string, unknown>>(params: {
  type: string;
  source: string;
  subject: string;
  data: T;
}): CloudEventEnvelope<T> {
  return {
    specversion: "1.0",
    id: `ce_${crypto.randomUUID()}`,
    source: params.source,
    type: params.type,
    subject: params.subject,
    time: new Date().toISOString(),
    datacontenttype: "application/json",
    data: params.data,
  };
}

export function evaluateProjectBootSla(bootMs: number): {
  bootMs: number;
  slaMs: number;
  withinSla: boolean;
} {
  return {
    bootMs,
    slaMs: F41_BOOT_SLA_MS,
    withinSla: bootMs <= F41_BOOT_SLA_MS,
  };
}

export function computeLocalTokenTaxSavings(params: {
  fileBytes: number;
  cloudRateUsdPerMillionChars?: number;
}): {
  estimatedChars: number;
  cloudEquivalentUsd: number;
  localCostUsd: number;
  savingsPct: number;
} {
  const rate = params.cloudRateUsdPerMillionChars ?? 3.0;
  const estimatedChars = Math.max(0, params.fileBytes);
  const cloudEquivalentUsd = Number(
    ((estimatedChars / 1_000_000) * rate).toFixed(6),
  );
  return {
    estimatedChars,
    cloudEquivalentUsd,
    localCostUsd: 0,
    savingsPct: estimatedChars > 0 ? 100 : 0,
  };
}

export function buildBootEvent(params: {
  workspaceId: string;
  tenantId: string;
  bootMs: number;
  zeroEgressEnforced: boolean;
  entryCount: number;
}): CloudEventEnvelope {
  return buildCloudEvent({
    type: "com.websitebuilder.f41.workspace.booted",
    source: `urn:website-builder:${F41_FEATURE_ID.toLowerCase()}`,
    subject: `workspace/${params.workspaceId}`,
    data: {
      featureId: F41_FEATURE_ID,
      tenantId: params.tenantId,
      workspaceId: params.workspaceId,
      ...evaluateProjectBootSla(params.bootMs),
      zeroEgressEnforced: params.zeroEgressEnforced,
      entryCount: params.entryCount,
    },
  });
}

export class TenantCircuitBreaker {
  private readonly failures = new Map<string, number[]>();
  private readonly openUntil = new Map<string, number>();

  constructor(
    private readonly failureThreshold = 5,
    private readonly windowMs = 30_000,
    private readonly cooldownMs = 30_000,
  ) {}

  isOpen(tenantId: string, nowMs = Date.now()): boolean {
    const until = this.openUntil.get(tenantId);
    if (until === undefined) return false;
    if (nowMs >= until) {
      this.openUntil.delete(tenantId);
      return false;
    }
    return true;
  }

  recordFailure(tenantId: string, nowMs = Date.now()): boolean {
    const cutoff = nowMs - this.windowMs;
    const recent = (this.failures.get(tenantId) ?? []).filter(
      (ts) => ts >= cutoff,
    );
    recent.push(nowMs);
    this.failures.set(tenantId, recent);
    if (recent.length >= this.failureThreshold) {
      this.openUntil.set(tenantId, nowMs + this.cooldownMs);
      return true;
    }
    return false;
  }

  recordSuccess(tenantId: string): void {
    this.failures.delete(tenantId);
    this.openUntil.delete(tenantId);
  }
}
