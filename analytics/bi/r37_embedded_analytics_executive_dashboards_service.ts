import { websiteBuilderReportSchedulesF23 } from "../../src/db/prod_schema";
import {
  DrizzleEmbedTokenRepository,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  type EmbedTokenRow,
  type FeatureStateRow,
  type FeatureStateTable,
  OptimisticLockError,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import {
  buildCloudEvent,
  type CloudEventEnvelope,
  formatSseStream,
  TenantCircuitBreaker,
} from "../../src/server/prod/runtime_primitives";
import {
  type EmbedJwtPayload,
  generateRs256KeyPair,
  mintRs256EmbedJwt,
  type Rs256KeyPair,
  verifyRs256EmbedJwt,
} from "./r37_embedded_analytics_executive_dashboards_adapter";
import {
  CLOUD_EVENT_TYPE,
  CONTRACT_ID,
  CONTRACT_VERSION,
  FEATURE_ID,
  type MintEmbedJwtInput,
  MintEmbedJwtSchema,
  type ReportScheduleCreateInput,
  ReportScheduleCreateSchema,
  type ReportSchedulePatchInput,
  ReportSchedulePatchSchema,
  VerifyEmbedJwtSchema,
} from "./r37_embedded_analytics_executive_dashboards_schema";

export interface R37EmbeddedAnalyticsServiceOptions {
  db: ProdDb;
  keyPair?: Rs256KeyPair;
  circuitBreaker?: TenantCircuitBreaker;
}

export interface CreateScheduleParams {
  tenantId: string;
  actorId: string;
  idempotencyKey: string;
  input: ReportScheduleCreateInput;
  nowMs?: number;
}

export interface UpdateScheduleParams {
  tenantId: string;
  actorId: string;
  id: string;
  input: ReportSchedulePatchInput;
  nowMs?: number;
}

export interface SoftDeleteScheduleParams {
  tenantId: string;
  actorId: string;
  id: string;
  nowMs?: number;
}

export interface MintEmbedTokenParams {
  tenantId: string;
  actorId: string;
  input: MintEmbedJwtInput;
  nowSec?: number;
}

export interface MintEmbedTokenResult {
  token: string;
  jti: string;
  expiresAtMs: number;
  tokenSha256: string;
  row: EmbedTokenRow;
  event: CloudEventEnvelope<Record<string, unknown>>;
}

export type VerifyEmbedTokenResult =
  | { valid: true; payload: EmbedJwtPayload; row: EmbedTokenRow }
  | { valid: false; reason: string };

export { OptimisticLockError };

export class R37EmbeddedAnalyticsService {
  private readonly scheduleRepo: DrizzleFeatureStateRepository;
  private readonly embedTokenRepo: DrizzleEmbedTokenRepository;
  private readonly usageLedger: DrizzleUsageLedgerRepository;
  private readonly keyPair: Rs256KeyPair;
  private readonly circuitBreaker: TenantCircuitBreaker;
  private readonly eventsByKey = new Map<
    string,
    CloudEventEnvelope<Record<string, unknown>>[]
  >();

  constructor(options: R37EmbeddedAnalyticsServiceOptions) {
    this.scheduleRepo = new DrizzleFeatureStateRepository(
      options.db,
      websiteBuilderReportSchedulesF23 as unknown as FeatureStateTable,
    );
    this.embedTokenRepo = new DrizzleEmbedTokenRepository(options.db);
    this.usageLedger = new DrizzleUsageLedgerRepository(options.db);
    this.keyPair = options.keyPair ?? generateRs256KeyPair();
    this.circuitBreaker = options.circuitBreaker ?? new TenantCircuitBreaker();
  }

  getPublicKeyPem(): string {
    return this.keyPair.publicKeyPem;
  }

  getKeyId(): string {
    return this.keyPair.kid;
  }

  private assertCircuitClosed(tenantId: string): void {
    if (this.circuitBreaker.isOpen(tenantId)) {
      throw new Error(`Circuit breaker open for tenant ${tenantId}`);
    }
  }

  private emitEvent(
    tenantId: string,
    subject: string,
    data: Record<string, unknown>,
    nowMs?: number,
  ): CloudEventEnvelope<Record<string, unknown>> {
    const event = buildCloudEvent<Record<string, unknown>>({
      type: CLOUD_EVENT_TYPE,
      source: `urn:atelier:${FEATURE_ID}:${CONTRACT_ID}`,
      subject,
      data: {
        ...data,
        tenantId,
        contract: CONTRACT_VERSION,
      },
      nowMs,
    });
    const key = `${tenantId}:${subject}`;
    const existing = this.eventsByKey.get(key) ?? [];
    existing.push(event);
    this.eventsByKey.set(key, existing);
    return event;
  }

  createSchedule(params: CreateScheduleParams): {
    row: FeatureStateRow;
    deduplicated: boolean;
    event: CloudEventEnvelope<Record<string, unknown>>;
  } {
    const startMs = Date.now();
    this.assertCircuitClosed(params.tenantId);

    const parsed = ReportScheduleCreateSchema.parse(params.input);
    const { row, deduplicated } = this.scheduleRepo.create({
      tenantId: params.tenantId,
      idempotencyKey: params.idempotencyKey,
      status: "active",
      payload: parsed,
      nowMs: params.nowMs,
    });

    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: FEATURE_ID,
      operation: deduplicated ? "schedule.create.dedup" : "schedule.create",
      units: 1,
      latencyMs: Math.max(0, Date.now() - startMs),
      statusCode: deduplicated ? 200 : 201,
      nowMs: params.nowMs,
    });

    const event = this.emitEvent(
      params.tenantId,
      row.id,
      {
        action: deduplicated ? "schedule.deduplicated" : "schedule.created",
        scheduleId: row.id,
        dashboardId: parsed.dashboardId,
        version: row.version,
      },
      params.nowMs,
    );

    this.circuitBreaker.recordSuccess(params.tenantId);
    return { row, deduplicated, event };
  }

  getSchedule(tenantId: string, id: string): FeatureStateRow | null {
    return this.scheduleRepo.findById(tenantId, id);
  }

  listSchedules(tenantId: string, limit = 50): FeatureStateRow[] {
    return this.scheduleRepo.listByTenant(tenantId, limit);
  }

  updateSchedule(params: UpdateScheduleParams): FeatureStateRow | null {
    const startMs = Date.now();
    this.assertCircuitClosed(params.tenantId);

    const parsed = ReportSchedulePatchSchema.parse(params.input);
    const current = this.scheduleRepo.findById(params.tenantId, params.id);
    if (!current) return null;

    const currentPayload = JSON.parse(current.payloadJson) as Record<
      string,
      unknown
    >;
    const mergedPayload: Record<string, unknown> = {
      ...currentPayload,
      ...(parsed.cronExpression !== undefined
        ? { cronExpression: parsed.cronExpression }
        : {}),
      ...(parsed.rlsFilters !== undefined
        ? { rlsFilters: parsed.rlsFilters }
        : {}),
    };

    const updated = this.scheduleRepo.updateWithOptimisticLock({
      tenantId: params.tenantId,
      id: params.id,
      expectedVersion: parsed.expectedVersion,
      status: parsed.status,
      payload: mergedPayload,
      nowMs: params.nowMs,
    });

    if (updated) {
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: FEATURE_ID,
        operation: "schedule.update",
        units: 1,
        latencyMs: Math.max(0, Date.now() - startMs),
        statusCode: 200,
        nowMs: params.nowMs,
      });

      this.emitEvent(
        params.tenantId,
        updated.id,
        {
          action: "schedule.updated",
          scheduleId: updated.id,
          version: updated.version,
          status: updated.status,
        },
        params.nowMs,
      );
      this.circuitBreaker.recordSuccess(params.tenantId);
    }

    return updated;
  }

  softDeleteSchedule(params: SoftDeleteScheduleParams): { deleted: boolean } {
    const startMs = Date.now();
    const deleted = this.scheduleRepo.softDelete({
      tenantId: params.tenantId,
      id: params.id,
      nowMs: params.nowMs,
    });

    if (deleted) {
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: FEATURE_ID,
        operation: "schedule.delete",
        units: 1,
        latencyMs: Math.max(0, Date.now() - startMs),
        statusCode: 200,
        nowMs: params.nowMs,
      });
      this.emitEvent(
        params.tenantId,
        params.id,
        {
          action: "schedule.deleted",
          scheduleId: params.id,
        },
        params.nowMs,
      );
    }

    return { deleted };
  }

  mintEmbedToken(params: MintEmbedTokenParams): MintEmbedTokenResult {
    const startMs = Date.now();
    this.assertCircuitClosed(params.tenantId);

    const parsed = MintEmbedJwtSchema.parse(params.input);
    const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
    const nowMs = nowSec * 1000;
    const rlsFilters = parsed.rlsFilters ?? {};

    const minted = mintRs256EmbedJwt({
      privateKeyPem: this.keyPair.privateKeyPem,
      kid: this.keyPair.kid,
      tenantId: params.tenantId,
      dashboardId: parsed.dashboardId,
      subject: parsed.subject,
      rlsFilters,
      ttlSeconds: parsed.ttlSeconds,
      nowSec,
    });

    const row = this.embedTokenRepo.recordMinted({
      tenantId: params.tenantId,
      dashboardId: parsed.dashboardId,
      jti: minted.jti,
      subject: parsed.subject,
      rlsFilter: rlsFilters,
      tokenSha256: minted.tokenSha256,
      expiresAt: minted.expiresAtMs,
      nowMs,
    });

    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: FEATURE_ID,
      operation: "embed_token.mint",
      units: 1,
      latencyMs: Math.max(0, Date.now() - startMs),
      statusCode: 201,
      nowMs,
    });

    const event = this.emitEvent(
      params.tenantId,
      parsed.dashboardId,
      {
        action: "embed_token.minted",
        dashboardId: parsed.dashboardId,
        jti: minted.jti,
        subject: parsed.subject,
        expiresAt: minted.expiresAtMs,
      },
      nowMs,
    );

    this.circuitBreaker.recordSuccess(params.tenantId);

    return {
      token: minted.token,
      jti: minted.jti,
      expiresAtMs: minted.expiresAtMs,
      tokenSha256: minted.tokenSha256,
      row,
      event,
    };
  }

  verifyEmbedToken(params: {
    token: string;
    expectedTenantId?: string;
    nowSec?: number;
  }): VerifyEmbedTokenResult {
    const parsed = VerifyEmbedJwtSchema.parse({ token: params.token });
    const verification = verifyRs256EmbedJwt({
      token: parsed.token,
      publicKeyPem: this.keyPair.publicKeyPem,
      expectedTenantId: params.expectedTenantId,
      nowSec: params.nowSec,
    });

    if (!verification.valid) {
      return verification;
    }

    const row = this.embedTokenRepo.findByJti(
      verification.payload.tenantId,
      verification.payload.jti,
    );
    if (!row) {
      return { valid: false, reason: "TOKEN_NOT_FOUND" };
    }
    if (row.revokedAt !== null) {
      return { valid: false, reason: "TOKEN_REVOKED" };
    }

    return {
      valid: true,
      payload: verification.payload,
      row,
    };
  }

  revokeEmbedToken(tenantId: string, jti: string, nowMs?: number): boolean {
    const revoked = this.embedTokenRepo.revokeByJti(tenantId, jti, nowMs);
    if (revoked) {
      this.emitEvent(
        tenantId,
        jti,
        {
          action: "embed_token.revoked",
          jti,
        },
        nowMs,
      );
    }
    return revoked;
  }

  listEmbedTokens(
    tenantId: string,
    dashboardId: string,
    limit = 100,
  ): EmbedTokenRow[] {
    return this.embedTokenRepo.listByDashboard(tenantId, dashboardId, limit);
  }

  streamSse(tenantId: string, id: string): string {
    const schedule = this.scheduleRepo.findById(tenantId, id);
    const key = `${tenantId}:${id}`;
    const recordedEvents = this.eventsByKey.get(key) ?? [];

    const sseEvents: Array<{ event: string; id?: string; data: unknown }> = [];

    if (recordedEvents.length > 0) {
      for (const ev of recordedEvents) {
        sseEvents.push({
          id: ev.id,
          event: ev.type,
          data: ev,
        });
      }
    } else if (schedule) {
      const snapshotEvent = buildCloudEvent({
        type: CLOUD_EVENT_TYPE,
        source: `urn:atelier:${FEATURE_ID}:${CONTRACT_ID}`,
        subject: schedule.id,
        data: {
          action: "schedule.snapshot",
          tenantId,
          scheduleId: schedule.id,
          status: schedule.status,
          version: schedule.version,
          contract: CONTRACT_VERSION,
        },
      });
      sseEvents.push({
        id: snapshotEvent.id,
        event: snapshotEvent.type,
        data: snapshotEvent,
      });
    } else {
      const emptyEvent = buildCloudEvent({
        type: CLOUD_EVENT_TYPE,
        source: `urn:atelier:${FEATURE_ID}:${CONTRACT_ID}`,
        subject: id,
        data: {
          action: "schedule.not_found",
          tenantId,
          scheduleId: id,
          contract: CONTRACT_VERSION,
        },
      });
      sseEvents.push({
        id: emptyEvent.id,
        event: emptyEvent.type,
        data: emptyEvent,
      });
    }

    return formatSseStream(sseEvents);
  }
}
