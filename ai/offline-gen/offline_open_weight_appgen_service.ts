import * as schema from "../../src/db/prod_schema";
import { randomUUID } from "node:crypto";
import {
  DrizzleFeatureStateRepository,
  DrizzleOfflineGenRunRepository,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import {
  buildCloudEvent,
  type CloudEventV1,
  enforceAirGapPolicy,
  synthesizeDeterministicComponent,
  TenantCircuitBreaker,
} from "./offline_open_weight_appgen_adapter";
import {
  F43_CIRCUIT_BREAKER_COOLDOWN_MS,
  F43_CIRCUIT_BREAKER_THRESHOLD,
  F43_FEATURE_ID,
  GenerateComponentSchema,
  type OfflineGenRunRecord,
  OfflineProfileCreateSchema,
  OfflineProfilePatchSchema,
  type OfflineProfileRecord,
} from "./offline_open_weight_appgen_schema";

export class NotFoundError extends Error {
  readonly code = "NOT_FOUND" as const;
  readonly status = 404 as const;
  constructor(message: string) {
    super(message);
    this.name = "NotFoundError";
  }
}

export class ConflictError extends Error {
  readonly code = "VERSION_CONFLICT" as const;
  readonly status = 409 as const;
  constructor(message: string) {
    super(message);
    this.name = "ConflictError";
  }
}

export interface OfflineOpenWeightAppgenServiceDeps {
  db: ProdDb;
  circuitBreaker?: TenantCircuitBreaker;
}

export interface GenerateComponentResult {
  run: OfflineGenRunRecord;
  tsxCode: string;
  jsonSchema: Record<string, unknown>;
  compiledPrompt: string;
  cloudEvent: CloudEventV1<Record<string, unknown>>;
}

export class OfflineOpenWeightAppgenService {
  readonly db: ProdDb;
  readonly stateRepo: DrizzleFeatureStateRepository<
    typeof schema.websiteBuilderOfflineOpenWeightAppgenF43
  >;
  readonly runRepo: DrizzleOfflineGenRunRepository;
  readonly circuitBreaker: TenantCircuitBreaker;

  constructor(deps: OfflineOpenWeightAppgenServiceDeps) {
    this.db = deps.db;
    this.stateRepo = new DrizzleFeatureStateRepository(
      deps.db,
      schema.websiteBuilderOfflineOpenWeightAppgenF43,
    );
    this.runRepo = new DrizzleOfflineGenRunRepository(deps.db);
    this.circuitBreaker =
      deps.circuitBreaker ??
      new TenantCircuitBreaker({
        failureThreshold: F43_CIRCUIT_BREAKER_THRESHOLD,
        cooldownMs: F43_CIRCUIT_BREAKER_COOLDOWN_MS,
      });
  }

  private assertNonEmpty(value: string, field: string): void {
    if (!value || value.trim().length === 0) {
      throw new Error(`${field} is required`);
    }
  }

  private toProfileRecord(row: unknown): OfflineProfileRecord {
    const r = row as Record<string, unknown>;
    let payload: Record<string, unknown> = r;
    if (r.payload && typeof r.payload === "object") {
      payload = r.payload as Record<string, unknown>;
    } else if (typeof r.payloadJson === "string") {
      try {
        const parsed = JSON.parse(r.payloadJson) as unknown;
        if (parsed && typeof parsed === "object") {
          payload = parsed as Record<string, unknown>;
        }
      } catch {
        payload = r;
      }
    }

    return {
      id: String(r.id ?? payload.id ?? ""),
      tenantId: String(r.tenantId ?? r.tenant_id ?? payload.tenantId ?? ""),
      name: String(payload.name ?? r.name ?? ""),
      backend: (payload.backend ??
        r.backend ??
        "vllm") as OfflineProfileRecord["backend"],
      modelName: String(
        payload.modelName ?? r.modelName ?? "Qwen2.5-Coder-7B-Instruct",
      ),
      endpointUrl: String(
        payload.endpointUrl ?? r.endpointUrl ?? "http://127.0.0.1:8000/v1",
      ),
      quantization: String(payload.quantization ?? r.quantization ?? "Q4_K_M"),
      contextWindow: Number(payload.contextWindow ?? r.contextWindow ?? 8192),
      maxTokens: Number(payload.maxTokens ?? r.maxTokens ?? 2048),
      temperature: Number(payload.temperature ?? r.temperature ?? 0),
      airGapStrict: Boolean(payload.airGapStrict ?? r.airGapStrict ?? true),
      allowNetworkEgress: Boolean(
        payload.allowNetworkEgress ?? r.allowNetworkEgress ?? false,
      ),
      slaMs: Number(payload.slaMs ?? r.slaMs ?? 15_000),
      status: (r.status ??
        payload.status ??
        "active") as OfflineProfileRecord["status"],
      version: Number(r.version ?? payload.version ?? 1),
      idempotencyKey: (r.idempotencyKey ??
        r.idempotency_key ??
        payload.idempotencyKey ??
        null) as string | null,
      metadata:
        payload.metadata && typeof payload.metadata === "object"
          ? (payload.metadata as Record<string, unknown>)
          : {},
      createdBy: String(r.createdBy ?? r.created_by ?? payload.createdBy ?? ""),
      updatedBy: String(r.updatedBy ?? r.updated_by ?? payload.updatedBy ?? ""),
      createdAt: String(
        r.createdAt ??
          r.created_at ??
          payload.createdAt ??
          new Date().toISOString(),
      ),
      updatedAt: String(
        r.updatedAt ??
          r.updated_at ??
          payload.updatedAt ??
          new Date().toISOString(),
      ),
      deletedAt: (r.deletedAt ?? r.deleted_at ?? payload.deletedAt ?? null) as
        | string
        | null,
    };
  }

  private toRunRecord(row: unknown): OfflineGenRunRecord {
    const r = row as Record<string, unknown>;
    return {
      id: String(r.id ?? ""),
      tenantId: String(r.tenantId ?? r.tenant_id ?? ""),
      profileId: String(r.profileId ?? r.profile_id ?? ""),
      actorId: String(r.actorId ?? r.actor_id ?? ""),
      backend: (r.backend ?? "vllm") as OfflineGenRunRecord["backend"],
      modelName: String(r.modelName ?? r.model_name ?? ""),
      componentName: String(r.componentName ?? r.component_name ?? ""),
      promptText: String(r.promptText ?? r.prompt_text ?? ""),
      compiledPrompt: String(r.compiledPrompt ?? r.compiled_prompt ?? ""),
      promptSha256: String(r.promptSha256 ?? r.prompt_sha256 ?? ""),
      outputCode: String(r.outputCode ?? r.output_code ?? ""),
      outputSha256: String(r.outputSha256 ?? r.output_sha256 ?? ""),
      schemaValid: Boolean(r.schemaValid ?? r.schema_valid ?? false),
      airGapPassed: Boolean(r.airGapPassed ?? r.air_gap_passed ?? false),
      latencyMs: Number(r.latencyMs ?? r.latency_ms ?? 0),
      slaMs: Number(r.slaMs ?? r.sla_ms ?? 15_000),
      withinSla: Boolean(r.withinSla ?? r.within_sla ?? false),
      status: (r.status ?? "succeeded") as OfflineGenRunRecord["status"],
      errorMessage: (r.errorMessage ?? r.error_message ?? null) as
        | string
        | null,
      cloudEventId: String(r.cloudEventId ?? r.cloud_event_id ?? ""),
      createdAt: String(
        r.createdAt ?? r.created_at ?? new Date().toISOString(),
      ),
    };
  }

  async createProfile(
    tenantId: string,
    actorId: string,
    idempotencyKey: string,
    rawInput: unknown,
  ): Promise<{
    profile: OfflineProfileRecord;
    idempotentReplay: boolean;
    cloudEvent: CloudEventV1;
  }> {
    this.assertNonEmpty(tenantId, "tenantId");
    this.assertNonEmpty(actorId, "actorId");
    this.assertNonEmpty(idempotencyKey, "idempotencyKey");

    const parsed = OfflineProfileCreateSchema.parse(rawInput);

    enforceAirGapPolicy({
      endpointUrl: parsed.endpointUrl,
      allowNetworkEgress: parsed.allowNetworkEgress,
    });

    const existingRows = await this.stateRepo.listByTenant(tenantId);
    const replay = existingRows
      .map((row) => this.toProfileRecord(row))
      .find(
        (p) => p.idempotencyKey === idempotencyKey && p.status !== "deleted",
      );

    if (replay) {
      return {
        profile: replay,
        idempotentReplay: true,
        cloudEvent: buildCloudEvent(
          "com.websitebuilder.f43.profile.replayed.v1",
          { profileId: replay.id, featureId: F43_FEATURE_ID },
          { tenantId, subject: replay.id },
        ),
      };
    }

    const now = new Date().toISOString();
    const id = `f43_prof_${randomUUID().slice(0, 12)}`;

    const record: OfflineProfileRecord = {
      id,
      tenantId,
      name: parsed.name,
      backend: parsed.backend,
      modelName: parsed.modelName,
      endpointUrl: parsed.endpointUrl,
      quantization: parsed.quantization,
      contextWindow: parsed.contextWindow,
      maxTokens: parsed.maxTokens,
      temperature: parsed.temperature,
      airGapStrict: parsed.airGapStrict,
      allowNetworkEgress: false,
      slaMs: parsed.slaMs,
      status: "active",
      version: 1,
      idempotencyKey,
      metadata: parsed.metadata,
      createdBy: actorId,
      updatedBy: actorId,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };

    this.stateRepo.create({
      id: record.id,
      tenantId,
      status: record.status,
      idempotencyKey,
      payload: record,
    });

    return {
      profile: record,
      idempotentReplay: false,
      cloudEvent: buildCloudEvent(
        "com.websitebuilder.f43.profile.created.v1",
        {
          profileId: record.id,
          backend: record.backend,
          modelName: record.modelName,
          featureId: F43_FEATURE_ID,
        },
        { tenantId, subject: record.id },
      ),
    };
  }

  async listProfiles(tenantId: string): Promise<OfflineProfileRecord[]> {
    this.assertNonEmpty(tenantId, "tenantId");
    const rows = await this.stateRepo.listByTenant(tenantId);
    return rows
      .map((row) => this.toProfileRecord(row))
      .filter(
        (profile) =>
          profile.tenantId === tenantId && profile.status !== "deleted",
      );
  }

  async getProfile(
    tenantId: string,
    id: string,
  ): Promise<OfflineProfileRecord> {
    this.assertNonEmpty(tenantId, "tenantId");
    this.assertNonEmpty(id, "id");

    const row = await this.stateRepo.findById(tenantId, id);
    if (!row) {
      throw new NotFoundError(
        `Offline profile "${id}" not found for tenant "${tenantId}"`,
      );
    }

    const profile = this.toProfileRecord(row);
    if (profile.tenantId !== tenantId || profile.status === "deleted") {
      throw new NotFoundError(
        `Offline profile "${id}" not found for tenant "${tenantId}"`,
      );
    }

    return profile;
  }

  async updateProfile(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: unknown,
  ): Promise<{ profile: OfflineProfileRecord; cloudEvent: CloudEventV1 }> {
    this.assertNonEmpty(tenantId, "tenantId");
    this.assertNonEmpty(actorId, "actorId");
    this.assertNonEmpty(id, "id");

    const patch = OfflineProfilePatchSchema.parse(rawInput);
    const current = await this.getProfile(tenantId, id);

    if (current.version !== patch.expectedVersion) {
      throw new ConflictError(
        `Optimistic lock mismatch for profile "${id}": expected version ${patch.expectedVersion}, actual version ${current.version}`,
      );
    }

    const nextEndpointUrl = patch.endpointUrl ?? current.endpointUrl;
    const nextAllowEgress =
      patch.allowNetworkEgress ?? current.allowNetworkEgress;

    enforceAirGapPolicy({
      endpointUrl: nextEndpointUrl,
      allowNetworkEgress: nextAllowEgress,
    });

    const now = new Date().toISOString();
    const updated: OfflineProfileRecord = {
      ...current,
      name: patch.name ?? current.name,
      backend: patch.backend ?? current.backend,
      modelName: patch.modelName ?? current.modelName,
      endpointUrl: nextEndpointUrl,
      quantization: patch.quantization ?? current.quantization,
      contextWindow: patch.contextWindow ?? current.contextWindow,
      maxTokens: patch.maxTokens ?? current.maxTokens,
      temperature: patch.temperature ?? current.temperature,
      airGapStrict: patch.airGapStrict ?? current.airGapStrict,
      allowNetworkEgress: nextAllowEgress,
      slaMs: patch.slaMs ?? current.slaMs,
      status: patch.status ?? current.status,
      metadata: patch.metadata ?? current.metadata,
      version: current.version + 1,
      updatedBy: actorId,
      updatedAt: now,
    };

    this.stateRepo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: patch.expectedVersion,
      status: updated.status,
      payload: updated,
    });

    return {
      profile: updated,
      cloudEvent: buildCloudEvent(
        "com.websitebuilder.f43.profile.updated.v1",
        {
          profileId: updated.id,
          version: updated.version,
          featureId: F43_FEATURE_ID,
        },
        { tenantId, subject: updated.id },
      ),
    };
  }

  async softDeleteProfile(
    tenantId: string,
    actorId: string,
    id: string,
  ): Promise<{ deleted: true; id: string; cloudEvent: CloudEventV1 }> {
    this.assertNonEmpty(tenantId, "tenantId");
    this.assertNonEmpty(actorId, "actorId");
    this.assertNonEmpty(id, "id");

    await this.getProfile(tenantId, id);
    this.stateRepo.softDelete({ tenantId, id });

    return {
      deleted: true,
      id,
      cloudEvent: buildCloudEvent(
        "com.websitebuilder.f43.profile.deleted.v1",
        { profileId: id, featureId: F43_FEATURE_ID },
        { tenantId, subject: id },
      ),
    };
  }

  async generateComponent(
    tenantId: string,
    actorId: string,
    rawInput: unknown,
  ): Promise<GenerateComponentResult> {
    this.assertNonEmpty(tenantId, "tenantId");
    this.assertNonEmpty(actorId, "actorId");

    this.circuitBreaker.assertAllowed(tenantId);

    const parsed = GenerateComponentSchema.parse(rawInput);
    const profile = await this.getProfile(tenantId, parsed.profileId);

    try {
      enforceAirGapPolicy({
        endpointUrl: profile.endpointUrl,
        prompt: parsed.prompt,
        allowNetworkEgress:
          parsed.allowNetworkEgress || profile.allowNetworkEgress,
      });

      const synth = synthesizeDeterministicComponent({
        componentName: parsed.componentName,
        prompt: parsed.prompt,
        schemaFields: parsed.schemaFields,
        modelName: profile.modelName,
        backend: profile.backend,
        slaMs: profile.slaMs,
      });

      if (!synth.schemaValid) {
        throw new Error(
          `Schema-locked component validation failed: ${synth.validationErrors.join("; ")}`,
        );
      }

      const now = new Date().toISOString();
      const runId = `f43_run_${randomUUID().slice(0, 12)}`;
      const cloudEvent = buildCloudEvent(
        "com.websitebuilder.f43.component.generated.v1",
        {
          runId,
          profileId: profile.id,
          componentName: synth.componentName,
          promptSha256: synth.promptSha256,
          outputSha256: synth.outputSha256,
          latencyMs: synth.latencyMs,
          withinSla: synth.withinSla,
          featureId: F43_FEATURE_ID,
        },
        { tenantId, subject: runId },
      );

      const runRecord: OfflineGenRunRecord = {
        id: runId,
        tenantId,
        profileId: profile.id,
        actorId,
        backend: profile.backend,
        modelName: profile.modelName,
        componentName: synth.componentName,
        promptText: parsed.prompt,
        compiledPrompt: synth.compiledPrompt,
        promptSha256: synth.promptSha256,
        outputCode: synth.tsxCode,
        outputSha256: synth.outputSha256,
        schemaValid: synth.schemaValid,
        airGapPassed: true,
        latencyMs: synth.latencyMs,
        slaMs: synth.slaMs,
        withinSla: synth.withinSla,
        status: "succeeded",
        errorMessage: null,
        cloudEventId: cloudEvent.id,
        createdAt: now,
      };

      this.runRepo.append({
        tenantId,
        profileId: profile.id,
        modelId: profile.modelName,
        promptSha256: runRecord.promptSha256,
        outputSha256: runRecord.outputSha256,
        latencyMs: runRecord.latencyMs,
        schemaValid: runRecord.schemaValid,
        egressBlocked: runRecord.egressBlocked,
      });
      this.circuitBreaker.recordSuccess(tenantId);

      return {
        run: runRecord,
        tsxCode: synth.tsxCode,
        jsonSchema: synth.jsonSchema,
        compiledPrompt: synth.compiledPrompt,
        cloudEvent,
      };
    } catch (err) {
      this.circuitBreaker.recordFailure(tenantId);
      throw err;
    }
  }

  async listRuns(
    tenantId: string,
    profileId: string,
  ): Promise<OfflineGenRunRecord[]> {
    this.assertNonEmpty(tenantId, "tenantId");
    this.assertNonEmpty(profileId, "profileId");

    // Ensure profile belongs to tenant (enforces cross-tenant isolation)
    await this.getProfile(tenantId, profileId);

    const rows = await this.runRepo.listByProfile(tenantId, profileId);
    return rows
      .map((row) => this.toRunRecord(row))
      .filter(
        (run) => run.tenantId === tenantId && run.profileId === profileId,
      );
  }
}
