import * as schema from "../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleWorkspaceEntryRepository,
  type FeatureStateRow,
  type ProdDb,
  type WorkspaceEntryRow,
} from "../../src/server/prod/db_repositories";
import {
  buildBootEvent,
  buildCloudEvent,
  type CloudEventEnvelope,
  computeLocalTokenTaxSavings,
  evaluateProjectBootSla,
  sha256Hex,
  TenantCircuitBreaker,
} from "./local_workspace_engine_adapter";
import {
  F41_FEATURE_ID,
  IndexEntrySchema,
  LocalWorkspaceCreateSchema,
  LocalWorkspacePatchSchema,
} from "./local_workspace_engine_schema";

export class LocalWorkspaceNotFoundError extends Error {
  constructor(tenantId: string, id: string) {
    super(`Local workspace '${id}' not found for tenant '${tenantId}'`);
    this.name = "LocalWorkspaceNotFoundError";
  }
}

export class LocalWorkspaceEngineService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly entryRepo: DrizzleWorkspaceEntryRepository;
  private readonly breaker: TenantCircuitBreaker;

  constructor(params: { db: ProdDb; circuitBreaker?: TenantCircuitBreaker }) {
    this.repo = new DrizzleFeatureStateRepository(
      params.db,
      schema.websiteBuilderLocalWorkspaceEngineF41,
    );
    this.entryRepo = new DrizzleWorkspaceEntryRepository(params.db);
    this.breaker =
      params.circuitBreaker ?? new TenantCircuitBreaker(5, 30_000, 30_000);
  }

  createWorkspace(
    tenantId: string,
    actorId: string,
    idempotencyKey: string,
    rawInput: unknown,
  ): {
    row: FeatureStateRow;
    deduplicated: boolean;
    event: CloudEventEnvelope;
  } {
    const startNs = process.hrtime.bigint();
    const input = LocalWorkspaceCreateSchema.parse(rawInput);
    const { row, deduplicated } = this.repo.create({
      tenantId,
      idempotencyKey,
      status: "active",
      payload: {
        featureId: F41_FEATURE_ID,
        ...input,
        actorId,
        zeroTokenTax: true,
      },
    });
    const bootMs = Math.max(
      0,
      Number(process.hrtime.bigint() - startNs) / 1_000_000,
    );
    const event = buildCloudEvent({
      type: "com.websitebuilder.f41.workspace.created",
      source: `urn:website-builder:${F41_FEATURE_ID.toLowerCase()}`,
      subject: `workspace/${row.id}`,
      data: {
        featureId: F41_FEATURE_ID,
        tenantId,
        actorId,
        deduplicated,
        ...evaluateProjectBootSla(bootMs),
        zeroEgressEnforced: input.zeroEgressEnforced,
      },
    });
    this.breaker.recordSuccess(tenantId);
    return { row, deduplicated, event };
  }

  listWorkspaces(tenantId: string, limit = 50): FeatureStateRow[] {
    return this.repo.listByTenant(tenantId, limit);
  }

  getWorkspace(tenantId: string, id: string): FeatureStateRow | null {
    return this.repo.findById(tenantId, id);
  }

  updateWorkspace(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: unknown,
  ): FeatureStateRow | null {
    const input = LocalWorkspacePatchSchema.parse(rawInput);
    const existing = this.repo.findById(tenantId, id);
    if (!existing) return null;
    const prevPayload = JSON.parse(existing.payloadJson) as Record<
      string,
      unknown
    >;
    const nextPayload = {
      ...prevPayload,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.provider !== undefined ? { provider: input.provider } : {}),
      ...(input.zeroEgressEnforced !== undefined
        ? { zeroEgressEnforced: input.zeroEgressEnforced }
        : {}),
      ...(input.grantedScopes !== undefined
        ? { grantedScopes: input.grantedScopes }
        : {}),
      updatedBy: actorId,
    };
    return this.repo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: input.expectedVersion,
      status: input.status ?? existing.status,
      payload: nextPayload,
    });
  }

  softDeleteWorkspace(tenantId: string, _actorId: string, id: string): boolean {
    return this.repo.softDelete({ tenantId, id });
  }

  indexEntry(
    tenantId: string,
    rawInput: unknown,
  ): {
    entry: WorkspaceEntryRow;
    savings: ReturnType<typeof computeLocalTokenTaxSavings>;
    event: CloudEventEnvelope;
  } {
    const input = IndexEntrySchema.parse(rawInput);
    const workspace = this.repo.findById(tenantId, input.workspaceId);
    if (!workspace) {
      throw new LocalWorkspaceNotFoundError(tenantId, input.workspaceId);
    }
    const sizeBytes = Buffer.byteLength(input.content, "utf8");
    const contentSha256 = sha256Hex(input.content);
    const entry = this.entryRepo.append({
      tenantId,
      workspaceId: input.workspaceId,
      relativePath: input.relativePath,
      sizeBytes,
      contentSha256,
      permissionScope: input.permissionScope,
    });
    const savings = computeLocalTokenTaxSavings({ fileBytes: sizeBytes });
    const event = buildCloudEvent({
      type: "com.websitebuilder.f41.entry.indexed",
      source: `urn:website-builder:${F41_FEATURE_ID.toLowerCase()}`,
      subject: `workspace/${input.workspaceId}/${input.relativePath}`,
      data: {
        entryId: entry.id,
        sizeBytes,
        contentSha256,
        savings,
      },
    });
    return { entry, savings, event };
  }

  listEntries(
    tenantId: string,
    workspaceId: string,
    limit = 200,
  ): WorkspaceEntryRow[] {
    return this.entryRepo.listByWorkspace(tenantId, workspaceId, limit);
  }

  bootWorkspace(
    tenantId: string,
    workspaceId: string,
  ): {
    workspace: FeatureStateRow;
    entries: WorkspaceEntryRow[];
    sla: ReturnType<typeof evaluateProjectBootSla>;
    event: CloudEventEnvelope;
  } {
    const startNs = process.hrtime.bigint();
    const workspace = this.repo.findById(tenantId, workspaceId);
    if (!workspace) {
      throw new LocalWorkspaceNotFoundError(tenantId, workspaceId);
    }
    const entries = this.entryRepo.listByWorkspace(tenantId, workspaceId, 200);
    const payload = JSON.parse(workspace.payloadJson) as {
      zeroEgressEnforced?: boolean;
    };
    const bootMs = Math.max(
      0,
      Number(process.hrtime.bigint() - startNs) / 1_000_000,
    );
    const sla = evaluateProjectBootSla(bootMs);
    const event = buildBootEvent({
      workspaceId,
      tenantId,
      bootMs,
      zeroEgressEnforced: Boolean(payload.zeroEgressEnforced ?? true),
      entryCount: entries.length,
    });
    return { workspace, entries, sla, event };
  }
}
