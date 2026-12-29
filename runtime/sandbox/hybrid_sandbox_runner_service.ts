import { performance } from "node:perf_hooks";
import * as schema from "../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleSandboxRunRepository,
  OptimisticLockError,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import {
  CircuitBreakerOpenError,
  TenantCircuitBreaker,
  buildCloudEvent,
  evaluateColdStartSla,
  isNetworkPolicyIsolated,
  selectRuntimeWithFallback,
  sha256Hex,
  type CloudEventEnvelope,
  type ColdStartSlaEvaluation,
} from "./hybrid_sandbox_runner_adapter";
import {
  ExecuteRunSchema,
  F42_FEATURE_ID,
  SandboxCreateSchema,
  SandboxPatchSchema,
  type NetworkPolicy,
  type SandboxPayload,
  type SandboxRuntime,
} from "./hybrid_sandbox_runner_schema";

export interface HybridSandboxRunnerServiceDeps {
  db: ProdDb;
  circuitBreaker?: TenantCircuitBreaker;
}

export interface CreateSandboxResult {
  row: Record<string, unknown>;
  deduplicated: boolean;
  event: CloudEventEnvelope<{
    featureId: typeof F42_FEATURE_ID;
    tenantId: string;
    actorId: string;
    sandboxId: string;
    runtime: SandboxRuntime;
    networkPolicy: NetworkPolicy;
    deduplicated: boolean;
  }>;
}

export interface ExecuteRunResult {
  run: Record<string, unknown>;
  runtime: SandboxRuntime;
  fallbackUsed: boolean;
  networkPolicy: NetworkPolicy;
  networkIsolated: boolean;
  coldStartMs: number;
  coldStartSla: ColdStartSlaEvaluation;
  stdout: string;
  stderr: string;
  logSha256: string;
  event: CloudEventEnvelope<{
    featureId: typeof F42_FEATURE_ID;
    tenantId: string;
    actorId: string;
    sandboxId: string;
    runtime: SandboxRuntime;
    fallbackUsed: boolean;
    networkPolicy: NetworkPolicy;
    coldStartMs: number;
    coldStartSlaPassed: boolean;
    logSha256: string;
  }>;
}

function extractSandboxPayload(
  row: Record<string, unknown>,
): Partial<SandboxPayload> {
  let candidate: Record<string, unknown> = (row.payload ??
    row.data ??
    row.state ??
    row) as Record<string, unknown>;
  if (typeof row.payloadJson === "string") {
    try {
      const parsedJson = JSON.parse(row.payloadJson) as unknown;
      if (parsedJson && typeof parsedJson === "object") {
        candidate = parsedJson as Record<string, unknown>;
      }
    } catch {
      // ignore parse error
    }
  }
  return {
    name: typeof candidate.name === "string" ? candidate.name : undefined,
    runtime:
      candidate.runtime === "docker" ||
      candidate.runtime === "podman" ||
      candidate.runtime === "webcontainer"
        ? candidate.runtime
        : undefined,
    networkPolicy:
      candidate.networkPolicy === "isolated" ||
      candidate.networkPolicy === "loopback-only" ||
      candidate.networkPolicy === "air-gapped"
        ? candidate.networkPolicy
        : undefined,
    image: typeof candidate.image === "string" ? candidate.image : undefined,
    cpuLimit:
      typeof candidate.cpuLimit === "number" ? candidate.cpuLimit : undefined,
    memoryLimitMb:
      typeof candidate.memoryLimitMb === "number"
        ? candidate.memoryLimitMb
        : undefined,
    status:
      candidate.status === "ready" ||
      candidate.status === "running" ||
      candidate.status === "stopped" ||
      candidate.status === "error" ||
      candidate.status === "deleted"
        ? candidate.status
        : undefined,
    env:
      candidate.env && typeof candidate.env === "object"
        ? (candidate.env as Record<string, string>)
        : undefined,
    metadata:
      candidate.metadata && typeof candidate.metadata === "object"
        ? (candidate.metadata as Record<string, unknown>)
        : undefined,
  };
}

export class HybridSandboxRunnerService {
  public readonly db: ProdDb;
  public readonly featureRepo: DrizzleFeatureStateRepository;
  public readonly runRepo: DrizzleSandboxRunRepository;
  public readonly circuitBreaker: TenantCircuitBreaker;

  constructor({ db, circuitBreaker }: HybridSandboxRunnerServiceDeps) {
    this.db = db;
    this.featureRepo = new DrizzleFeatureStateRepository(
      db,
      schema.websiteBuilderHybridSandboxRunnerF42,
    );
    this.runRepo = new DrizzleSandboxRunRepository(db);
    this.circuitBreaker = circuitBreaker ?? new TenantCircuitBreaker(5, 30_000);
  }

  public async createSandbox(
    tenantId: string,
    actorId: string,
    idempotencyKey: string,
    rawInput: unknown,
  ): Promise<CreateSandboxResult> {
    const parsed = SandboxCreateSchema.parse(rawInput);

    const payload: SandboxPayload = {
      name: parsed.name,
      runtime: parsed.runtime,
      networkPolicy: parsed.networkPolicy,
      ...(parsed.image ? { image: parsed.image } : {}),
      cpuLimit: parsed.cpuLimit,
      memoryLimitMb: parsed.memoryLimitMb,
      status: "ready",
      env: parsed.env,
      metadata: parsed.metadata,
    };

    const { row, deduplicated } = await this.featureRepo.create({
      tenantId,
      actorId,
      idempotencyKey,
      payload,
    });

    const record = row as unknown as Record<string, unknown>;
    const sandboxId = String(record.id ?? "");

    const event = buildCloudEvent({
      type: `${F42_FEATURE_ID}.sandbox.created`,
      subject: sandboxId,
      data: {
        featureId: F42_FEATURE_ID,
        tenantId,
        actorId,
        sandboxId,
        runtime: payload.runtime,
        networkPolicy: payload.networkPolicy,
        deduplicated,
      },
    });

    return { row: record, deduplicated, event };
  }

  public async listSandboxes(
    tenantId: string,
  ): Promise<Array<Record<string, unknown>>> {
    const rows = await this.featureRepo.listByTenant(tenantId);
    return rows as unknown as Array<Record<string, unknown>>;
  }

  public async getSandbox(
    tenantId: string,
    id: string,
  ): Promise<Record<string, unknown> | null> {
    const row = await this.featureRepo.findById(tenantId, id);
    return (row as unknown as Record<string, unknown>) ?? null;
  }

  public async updateSandbox(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: unknown,
  ): Promise<Record<string, unknown> | null> {
    const parsed = SandboxPatchSchema.parse(rawInput);
    const { expectedVersion, ...patchFields } = parsed;

    const existing = await this.getSandbox(tenantId, id);
    if (!existing) {
      return null;
    }

    const currentPayload = extractSandboxPayload(existing);
    const nextPayload: SandboxPayload = {
      name: patchFields.name ?? currentPayload.name ?? "unnamed-sandbox",
      runtime: patchFields.runtime ?? currentPayload.runtime ?? "docker",
      networkPolicy:
        patchFields.networkPolicy ?? currentPayload.networkPolicy ?? "isolated",
      ...(patchFields.image !== undefined
        ? { image: patchFields.image }
        : currentPayload.image
          ? { image: currentPayload.image }
          : {}),
      cpuLimit: patchFields.cpuLimit ?? currentPayload.cpuLimit ?? 2,
      memoryLimitMb:
        patchFields.memoryLimitMb ?? currentPayload.memoryLimitMb ?? 1024,
      status: patchFields.status ?? currentPayload.status ?? "ready",
      env: patchFields.env ?? currentPayload.env ?? {},
      metadata: patchFields.metadata ?? currentPayload.metadata ?? {},
    };

    try {
      const updated = await this.featureRepo.updateWithOptimisticLock({
        tenantId,
        id,
        actorId,
        expectedVersion,
        payload: nextPayload,
      });
      return (updated as unknown as Record<string, unknown>) ?? null;
    } catch (error) {
      if (error instanceof OptimisticLockError) {
        throw error;
      }
      throw error;
    }
  }

  public async softDeleteSandbox(
    tenantId: string,
    actorId: string,
    id: string,
  ): Promise<boolean> {
    const deleted: boolean = await this.featureRepo.softDelete({
      tenantId,
      id,
    });
    return deleted;
  }

  public async executeRun(
    tenantId: string,
    actorId: string,
    rawInput: unknown,
  ): Promise<ExecuteRunResult> {
    if (!this.circuitBreaker.canExecute(tenantId)) {
      throw new CircuitBreakerOpenError(
        tenantId,
        this.circuitBreaker.getRetryAfterMs(tenantId),
      );
    }

    const startTime = performance.now();

    try {
      const parsed = ExecuteRunSchema.parse(rawInput);

      const sandbox = await this.getSandbox(tenantId, parsed.sandboxId);
      if (!sandbox) {
        throw new Error(
          `Sandbox "${parsed.sandboxId}" not found for tenant "${tenantId}"`,
        );
      }

      const payload = extractSandboxPayload(sandbox);
      const preferredRuntime: SandboxRuntime = payload.runtime ?? "docker";
      const networkPolicy: NetworkPolicy = payload.networkPolicy ?? "isolated";

      const selection = selectRuntimeWithFallback(preferredRuntime, {
        simulateNoDocker: parsed.simulateNoDocker,
        simulateNoPodman: parsed.simulateNoPodman,
      });

      const stdout = [
        `[${F42_FEATURE_ID}] runtime=${selection.runtime} fallbackUsed=${selection.fallbackUsed} policy=${networkPolicy}`,
        `[${parsed.language}] $ ${parsed.command}`,
      ].join("\n");
      const stderr = "";
      const logSha256 = sha256Hex(`${stdout}\n${stderr}`);

      const coldStartMs = Math.max(
        0,
        Math.round((performance.now() - startTime) * 1000) / 1000,
      );
      const coldStartSla = evaluateColdStartSla(
        coldStartMs,
        selection.coldStartSlaMs,
      );

      const runRow = this.runRepo.append({
        tenantId,
        sandboxId: parsed.sandboxId,
        runtime: selection.runtime,
        fallbackUsed: selection.fallbackUsed,
        startupMs: Math.round(coldStartMs),
        exitCode: 0,
        logSha256,
      });

      this.circuitBreaker.recordSuccess(tenantId);

      const event = buildCloudEvent({
        type: `${F42_FEATURE_ID}.sandbox.run.completed`,
        subject: parsed.sandboxId,
        data: {
          featureId: F42_FEATURE_ID,
          tenantId,
          actorId,
          sandboxId: parsed.sandboxId,
          runtime: selection.runtime,
          fallbackUsed: selection.fallbackUsed,
          networkPolicy,
          startupMs: Math.round(coldStartMs),
          coldStartSlaPassed: coldStartSla.passed,
          logSha256,
        },
      });

      return {
        run: runRow as unknown as Record<string, unknown>,
        runtime: selection.runtime,
        fallbackUsed: selection.fallbackUsed,
        networkPolicy,
        networkIsolated: isNetworkPolicyIsolated(networkPolicy),
        coldStartMs,
        startupMs: Math.round(coldStartMs),
        coldStartSla,
        stdout,
        stderr,
        logSha256,
        event,
      };
    } catch (error) {
      this.circuitBreaker.recordFailure(tenantId);
      throw error;
    }
  }

  public async listRuns(
    tenantId: string,
    sandboxId: string,
  ): Promise<Array<Record<string, unknown>>> {
    const sandbox = await this.getSandbox(tenantId, sandboxId);
    if (!sandbox) {
      return [];
    }
    const runs = await this.runRepo.listBySandbox(tenantId, sandboxId);
    return runs as unknown as Array<Record<string, unknown>>;
  }
}
