import crypto from "node:crypto";
import { websiteBuilderCrdtCobuildF63 } from "../../src/db/prod_schema";
import {
  DrizzleCrdtOpRepository,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  type CrdtOpRow,
  type FeatureRecord,
  type FeatureStateTable,
  type ProdDb,
  toFeatureRecord,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import {
  ApplyCrdtOpSchema,
  CRDT_FEATURE_ID,
  CrdtAccessDeniedError,
  CrdtCrossTenantError,
  CrdtNotFoundError,
  CrdtTurnLockConflictError,
  CreateCrdtSessionSchema,
  UpdateCrdtSessionSchema,
  type ApplyCrdtOpInput,
  type CrdtOpResult,
  type CrdtSessionPayload,
  type CrdtTurnLockState,
  type CreateCrdtSessionInput,
  type UpdateCrdtSessionInput,
} from "./crdt_cobuild_contracts";

export class CrdtCobuildService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly opRepo: DrizzleCrdtOpRepository;
  private readonly usageRepo: DrizzleUsageLedgerRepository;
  private readonly breaker: TenantCircuitBreaker;
  private readonly nowMs: () => number;

  constructor(db: ProdDb, nowMs: () => number = () => Date.now()) {
    this.nowMs = nowMs;
    this.repo = new DrizzleFeatureStateRepository(
      db,
      websiteBuilderCrdtCobuildF63 as unknown as FeatureStateTable,
    );
    this.opRepo = new DrizzleCrdtOpRepository(db);
    this.usageRepo = new DrizzleUsageLedgerRepository(db);
    this.breaker = new TenantCircuitBreaker(5, 30_000, 30_000, this.nowMs);
  }

  private computeStateSha256(params: {
    documentPath: string;
    content: string;
    clockTick: number;
    turnLockState: CrdtTurnLockState;
    lockHolderId: string | null;
  }): string {
    return crypto
      .createHash("sha256")
      .update(
        JSON.stringify({
          documentPath: params.documentPath,
          content: params.content,
          clockTick: params.clockTick,
          turnLockState: params.turnLockState,
          lockHolderId: params.lockHolderId,
        }),
        "utf8",
      )
      .digest("hex");
  }

  private buildPreviewUrl(
    previewBaseUrl: string,
    sessionId: string,
    clockTick: number,
    stateSha256: string,
  ): string {
    const normalizedBase = previewBaseUrl.replace(/\/+$/, "");
    return `${normalizedBase}/sessions/${encodeURIComponent(sessionId)}?clock=${clockTick}&rev=${stateSha256.slice(0, 12)}`;
  }

  createSession(
    tenantId: string,
    actorId: string,
    rawInput: CreateCrdtSessionInput,
  ): FeatureRecord<CrdtSessionPayload> {
    const input = CreateCrdtSessionSchema.parse(rawInput);
    if (input.actorRole === "viewer") {
      throw new CrdtAccessDeniedError(
        actorId,
        input.actorRole,
        "create_session",
      );
    }

    const t0 = performance.now();
    const now = this.nowMs();
    const sessionId = `crdt_${crypto.randomUUID()}`;
    const idempotencyKey =
      input.idempotencyKey ?? `${input.workspaceId}:${input.name}:${sessionId}`;

    const existing = this.repo.findByIdempotencyKey(tenantId, idempotencyKey);
    if (existing) {
      return toFeatureRecord<CrdtSessionPayload>(existing);
    }

    const stateSha256 = this.computeStateSha256({
      documentPath: input.documentPath,
      content: input.initialContent,
      clockTick: 0,
      turnLockState: "idle",
      lockHolderId: null,
    });
    const previewUrl = this.buildPreviewUrl(
      input.previewBaseUrl,
      sessionId,
      0,
      stateSha256,
    );

    const payload: CrdtSessionPayload = {
      name: input.name,
      workspaceId: input.workspaceId,
      documentPath: input.documentPath,
      content: input.initialContent,
      previewBaseUrl: input.previewBaseUrl,
      previewUrl,
      lamportClock: 0,
      turnLockState: "idle",
      lockHolderId: null,
      lastStateSha256: stateSha256,
      opCount: 0,
      queuedPrompts: [],
      metadata: input.metadata ?? {},
    };

    const { row } = this.repo.create({
      id: sessionId,
      tenantId,
      idempotencyKey,
      status: "active",
      payload,
      nowMs: now,
    });

    const latencyMs = Math.max(0, Math.round(performance.now() - t0));
    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: CRDT_FEATURE_ID,
      operation: "create_session",
      units: 1,
      latencyMs,
      statusCode: 201,
      nowMs: now,
    });

    return toFeatureRecord<CrdtSessionPayload>(row);
  }

  getSession(
    tenantId: string,
    sessionId: string,
  ): FeatureRecord<CrdtSessionPayload> {
    const row = this.repo.findById(tenantId, sessionId);
    if (!row) {
      const ownerTenant = this.repo.findOwnerTenantById(sessionId);
      if (ownerTenant && ownerTenant !== tenantId) {
        throw new CrdtCrossTenantError(sessionId);
      }
      throw new CrdtNotFoundError(sessionId);
    }
    return toFeatureRecord<CrdtSessionPayload>(row);
  }

  listSessions(
    tenantId: string,
    limit = 50,
  ): FeatureRecord<CrdtSessionPayload>[] {
    return this.repo
      .listByTenant(tenantId, limit)
      .map((row) => toFeatureRecord<CrdtSessionPayload>(row));
  }

  updateSession(
    tenantId: string,
    actorId: string,
    sessionId: string,
    rawInput: UpdateCrdtSessionInput,
  ): FeatureRecord<CrdtSessionPayload> {
    const input = UpdateCrdtSessionSchema.parse(rawInput);
    const t0 = performance.now();
    const current = this.getSession(tenantId, sessionId);

    const nextDocumentPath = input.documentPath ?? current.payload.documentPath;
    const nextPreviewBaseUrl =
      input.previewBaseUrl ?? current.payload.previewBaseUrl;
    const nextStateSha256 = this.computeStateSha256({
      documentPath: nextDocumentPath,
      content: current.payload.content,
      clockTick: current.payload.lamportClock,
      turnLockState: current.payload.turnLockState,
      lockHolderId: current.payload.lockHolderId,
    });
    const nextPreviewUrl = this.buildPreviewUrl(
      nextPreviewBaseUrl,
      sessionId,
      current.payload.lamportClock,
      nextStateSha256,
    );

    const nextPayload: CrdtSessionPayload = {
      ...current.payload,
      name: input.name ?? current.payload.name,
      documentPath: nextDocumentPath,
      previewBaseUrl: nextPreviewBaseUrl,
      previewUrl: nextPreviewUrl,
      lastStateSha256: nextStateSha256,
      metadata: input.metadata ?? current.payload.metadata,
    };

    const now = this.nowMs();
    const updated = this.repo.updateWithOptimisticLock({
      tenantId,
      id: sessionId,
      expectedVersion: input.expectedVersion,
      status: input.status ?? current.status,
      payload: nextPayload,
      nowMs: now,
    });

    if (!updated) {
      throw new CrdtNotFoundError(sessionId);
    }

    const latencyMs = Math.max(0, Math.round(performance.now() - t0));
    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: CRDT_FEATURE_ID,
      operation: "update_session",
      units: 1,
      latencyMs,
      statusCode: 200,
      nowMs: now,
    });

    return toFeatureRecord<CrdtSessionPayload>(updated);
  }

  deleteSession(tenantId: string, actorId: string, sessionId: string): boolean {
    const ownerTenant = this.repo.findOwnerTenantById(sessionId);
    if (ownerTenant && ownerTenant !== tenantId) {
      throw new CrdtCrossTenantError(sessionId);
    }

    const t0 = performance.now();
    const now = this.nowMs();
    const deleted = this.repo.softDelete({
      tenantId,
      id: sessionId,
      nowMs: now,
    });

    if (deleted) {
      const latencyMs = Math.max(0, Math.round(performance.now() - t0));
      this.usageRepo.record({
        tenantId,
        actorId,
        featureId: CRDT_FEATURE_ID,
        operation: "delete_session",
        units: 1,
        latencyMs,
        statusCode: 200,
        nowMs: now,
      });
    }

    return deleted;
  }

  listOps(tenantId: string, sessionId: string, limit = 200): CrdtOpRow[] {
    const ownerTenant = this.repo.findOwnerTenantById(sessionId);
    if (ownerTenant && ownerTenant !== tenantId) {
      throw new CrdtCrossTenantError(sessionId);
    }
    return this.opRepo.listBySession(tenantId, sessionId, limit);
  }

  applyOp(
    tenantId: string,
    actorId: string,
    sessionId: string,
    rawInput: ApplyCrdtOpInput,
  ): CrdtOpResult {
    const input = ApplyCrdtOpSchema.parse(rawInput);
    const t0 = performance.now();

    // R22 workspace ACL role enforcement
    if (input.actorRole === "viewer") {
      throw new CrdtAccessDeniedError(actorId, input.actorRole, input.opType);
    }

    const session = this.getSession(tenantId, sessionId);
    const payload = session.payload;
    const now = this.nowMs();

    // Advance Lamport clock deterministically
    const nextClock = Math.max(payload.lamportClock, input.clientClock) + 1;

    // Circuit breaker open -> degraded fallback without mutating document state
    if (this.breaker.isOpen(tenantId)) {
      const latencyMs = Math.max(0, Math.round(performance.now() - t0));
      const stateSha256 = this.computeStateSha256({
        documentPath: payload.documentPath,
        content: payload.content,
        clockTick: nextClock,
        turnLockState: payload.turnLockState,
        lockHolderId: payload.lockHolderId,
      });
      const previewUrl = this.buildPreviewUrl(
        payload.previewBaseUrl,
        sessionId,
        nextClock,
        stateSha256,
      );
      const op = this.opRepo.record({
        tenantId,
        sessionId,
        actorId,
        opType: input.opType,
        turnLockState: payload.turnLockState,
        clockTick: nextClock,
        latencyMs,
        stateSha256,
        nowMs: now,
      });
      this.usageRepo.record({
        tenantId,
        actorId,
        featureId: CRDT_FEATURE_ID,
        operation: `apply_op:${input.opType}:degraded`,
        units: 1,
        latencyMs,
        statusCode: 503,
        nowMs: now,
      });
      return {
        session,
        op,
        turnLockState: payload.turnLockState,
        clockTick: nextClock,
        previewUrl,
        stateSha256,
        degraded: true,
        latencyMs,
      };
    }

    // Turn-lock FSM: idle -> locked -> committing -> idle
    let nextLockState: CrdtTurnLockState = payload.turnLockState;
    let nextLockHolder: string | null = payload.lockHolderId;
    let nextContent = payload.content;
    const nextQueuedPrompts = [...payload.queuedPrompts];

    switch (input.opType) {
      case "acquire_lock": {
        if (payload.turnLockState === "idle") {
          nextLockState = "locked";
          nextLockHolder = actorId;
        } else if (
          payload.turnLockState === "locked" &&
          payload.lockHolderId === actorId
        ) {
          nextLockState = "locked";
          nextLockHolder = actorId;
        } else {
          throw new CrdtTurnLockConflictError(
            sessionId,
            payload.turnLockState,
            payload.lockHolderId,
            actorId,
          );
        }
        break;
      }
      case "prompt_enqueue": {
        if (
          payload.turnLockState !== "idle" &&
          payload.lockHolderId !== actorId
        ) {
          throw new CrdtTurnLockConflictError(
            sessionId,
            payload.turnLockState,
            payload.lockHolderId,
            actorId,
          );
        }
        if (input.patchContent.length > 0) {
          nextQueuedPrompts.push(input.patchContent);
        }
        break;
      }
      case "edit": {
        if (
          payload.turnLockState !== "idle" &&
          payload.lockHolderId !== actorId
        ) {
          throw new CrdtTurnLockConflictError(
            sessionId,
            payload.turnLockState,
            payload.lockHolderId,
            actorId,
          );
        }
        if (input.patchContent.length > 0) {
          nextContent =
            nextContent.length > 0
              ? `${nextContent}\n${input.patchContent}`
              : input.patchContent;
        }
        break;
      }
      case "commit_lock": {
        if (payload.turnLockState === "idle") {
          throw new CrdtTurnLockConflictError(
            sessionId,
            payload.turnLockState,
            payload.lockHolderId,
            actorId,
            `Cannot commit lock on session '${sessionId}' while state is 'idle'.`,
          );
        }
        if (payload.lockHolderId !== actorId) {
          throw new CrdtTurnLockConflictError(
            sessionId,
            payload.turnLockState,
            payload.lockHolderId,
            actorId,
          );
        }
        // Step through committing -> idle atomically
        nextLockState = "committing";
        if (input.patchContent.length > 0) {
          nextContent =
            nextContent.length > 0
              ? `${nextContent}\n${input.patchContent}`
              : input.patchContent;
        }
        nextLockState = "idle";
        nextLockHolder = null;
        break;
      }
      case "release_lock": {
        if (payload.turnLockState === "idle") {
          nextLockState = "idle";
          nextLockHolder = null;
        } else if (
          payload.lockHolderId !== actorId &&
          input.actorRole !== "admin"
        ) {
          throw new CrdtTurnLockConflictError(
            sessionId,
            payload.turnLockState,
            payload.lockHolderId,
            actorId,
          );
        } else {
          nextLockState = "idle";
          nextLockHolder = null;
        }
        break;
      }
    }

    if (input.simulateSyncFailure) {
      this.breaker.recordFailure(tenantId);
      const latencyMs = Math.max(0, Math.round(performance.now() - t0));
      const stateSha256 = this.computeStateSha256({
        documentPath: payload.documentPath,
        content: payload.content,
        clockTick: nextClock,
        turnLockState: payload.turnLockState,
        lockHolderId: payload.lockHolderId,
      });
      const previewUrl = this.buildPreviewUrl(
        payload.previewBaseUrl,
        sessionId,
        nextClock,
        stateSha256,
      );
      const op = this.opRepo.record({
        tenantId,
        sessionId,
        actorId,
        opType: input.opType,
        turnLockState: payload.turnLockState,
        clockTick: nextClock,
        latencyMs,
        stateSha256,
        nowMs: now,
      });
      this.usageRepo.record({
        tenantId,
        actorId,
        featureId: CRDT_FEATURE_ID,
        operation: `apply_op:${input.opType}:sync_failure`,
        units: 1,
        latencyMs,
        statusCode: 502,
        nowMs: now,
      });
      return {
        session,
        op,
        turnLockState: payload.turnLockState,
        clockTick: nextClock,
        previewUrl,
        stateSha256,
        degraded: true,
        latencyMs,
      };
    }

    this.breaker.recordSuccess(tenantId);

    const stateSha256 = this.computeStateSha256({
      documentPath: input.documentPath,
      content: nextContent,
      clockTick: nextClock,
      turnLockState: nextLockState,
      lockHolderId: nextLockHolder,
    });
    const previewUrl = this.buildPreviewUrl(
      payload.previewBaseUrl,
      sessionId,
      nextClock,
      stateSha256,
    );

    const nextPayload: CrdtSessionPayload = {
      ...payload,
      documentPath: input.documentPath,
      content: nextContent,
      previewUrl,
      lamportClock: nextClock,
      turnLockState: nextLockState,
      lockHolderId: nextLockHolder,
      lastStateSha256: stateSha256,
      opCount: payload.opCount + 1,
      queuedPrompts: nextQueuedPrompts,
    };

    const updatedRow = this.repo.updateWithOptimisticLock({
      tenantId,
      id: sessionId,
      expectedVersion: session.version,
      payload: nextPayload,
      nowMs: now,
    });
    if (!updatedRow) {
      throw new CrdtNotFoundError(sessionId);
    }

    const latencyMs = Math.max(0, Math.round(performance.now() - t0));
    const op = this.opRepo.record({
      tenantId,
      sessionId,
      actorId,
      opType: input.opType,
      turnLockState: nextLockState,
      clockTick: nextClock,
      latencyMs,
      stateSha256,
      nowMs: now,
    });
    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: CRDT_FEATURE_ID,
      operation: `apply_op:${input.opType}`,
      units: 1,
      latencyMs,
      statusCode: 200,
      nowMs: now,
    });

    return {
      session: toFeatureRecord<CrdtSessionPayload>(updatedRow),
      op,
      turnLockState: nextLockState,
      clockTick: nextClock,
      previewUrl,
      stateSha256,
      degraded: false,
      latencyMs,
    };
  }
}
