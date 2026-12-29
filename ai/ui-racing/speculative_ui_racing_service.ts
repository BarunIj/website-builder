import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import { websiteBuilderSpeculativeUiRacingF48 } from "../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  DrizzleVariantRaceRepository,
  OptimisticLockError,
  toFeatureRecord,
  type FeatureRecord,
  type FeatureStateTable,
  type ProdDb,
  type VariantRaceRow,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import {
  generateSpeculativeVariants,
  type SpeculativeVariant,
} from "./speculative_ui_racing_adapter";
import {
  CreateRacerSchema,
  RunVariantRaceSchema,
  UpdateRacerSchema,
  type CreateRacerInput,
  type RacerPayload,
  type RunVariantRaceInput,
  type UpdateRacerInput,
} from "./speculative_ui_racing_schema";

export { OptimisticLockError };

export class RacerNotFoundError extends Error {
  readonly code = "RACER_NOT_FOUND";
  constructor(id: string) {
    super(`Speculative UI racer '${id}' was not found for this tenant.`);
    this.name = "RacerNotFoundError";
  }
}

export interface RunRaceResult {
  race: VariantRaceRow;
  variants: SpeculativeVariant[];
  winner: SpeculativeVariant;
  localIframeCsp: string;
  tokenSavingsPct: number;
  replayed: boolean;
}

export class SpeculativeUiRacingService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly races: DrizzleVariantRaceRepository;
  private readonly usage: DrizzleUsageLedgerRepository;
  private readonly breaker: TenantCircuitBreaker;
  private readonly raceIdemCache = new Map<string, RunRaceResult>();

  constructor(
    db: ProdDb,
    private readonly nowMs: () => number = () => Date.now(),
  ) {
    this.repo = new DrizzleFeatureStateRepository(
      db,
      websiteBuilderSpeculativeUiRacingF48 as unknown as FeatureStateTable,
    );
    this.races = new DrizzleVariantRaceRepository(db);
    this.usage = new DrizzleUsageLedgerRepository(db);
    this.breaker = new TenantCircuitBreaker(5, 30_000, 30_000, this.nowMs);
  }

  createRacer(
    tenantId: string,
    actorId: string,
    rawInput: Partial<CreateRacerInput> & { name: string },
    idempotencyKey?: string,
  ): { record: FeatureRecord<RacerPayload>; replayed: boolean } {
    const parsed = CreateRacerSchema.parse(rawInput);
    const t0 = performance.now();
    const idemKey = idempotencyKey ?? `f48_${crypto.randomUUID()}`;
    const payload: RacerPayload = {
      name: parsed.name,
      candidateModels: parsed.candidateModels,
      smallModelDraftMode: parsed.smallModelDraftMode,
      r16FlagKey: parsed.r16FlagKey,
      iframeSandboxPolicy: parsed.iframeSandboxPolicy,
      status: "active",
    } as RacerPayload;

    const { row, deduplicated } = this.repo.create({
      tenantId,
      idempotencyKey: idemKey,
      status: "active",
      payload,
      nowMs: this.nowMs(),
    });
    this.breaker.recordSuccess(tenantId);

    if (!deduplicated) {
      this.usage.record({
        tenantId,
        actorId,
        featureId: "R36-F48",
        operation: "create_racer",
        units: 1,
        latencyMs: Math.max(1, Math.round(performance.now() - t0)),
        statusCode: 201,
        nowMs: this.nowMs(),
      });
    }

    return {
      record: toFeatureRecord<RacerPayload>(row),
      replayed: deduplicated,
    };
  }

  getRacer(tenantId: string, id: string): FeatureRecord<RacerPayload> | null {
    const row = this.repo.findById(tenantId, id);
    return row ? toFeatureRecord<RacerPayload>(row) : null;
  }

  listRacers(tenantId: string): FeatureRecord<RacerPayload>[] {
    return this.repo
      .listByTenant(tenantId)
      .map((row) => toFeatureRecord<RacerPayload>(row));
  }

  updateRacer(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: UpdateRacerInput,
  ): FeatureRecord<RacerPayload> {
    const parsed = UpdateRacerSchema.parse(rawInput);
    const current = this.getRacer(tenantId, id);
    if (!current) {
      throw new RacerNotFoundError(id);
    }

    const t0 = performance.now();
    const updatedPayload: RacerPayload = {
      ...current.payload,
      name: parsed.name ?? current.payload.name,
      smallModelDraftMode:
        parsed.smallModelDraftMode ?? current.payload.smallModelDraftMode,
      candidateModels:
        parsed.candidateModels ?? current.payload.candidateModels,
      status: parsed.status ?? current.status,
    } as RacerPayload;

    const updated = this.repo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: parsed.expectedVersion,
      status: parsed.status,
      payload: updatedPayload,
      nowMs: this.nowMs(),
    });
    if (!updated) {
      throw new RacerNotFoundError(id);
    }

    this.usage.record({
      tenantId,
      actorId,
      featureId: "R36-F48",
      operation: "update_racer",
      units: 1,
      latencyMs: Math.max(1, Math.round(performance.now() - t0)),
      statusCode: 200,
      nowMs: this.nowMs(),
    });

    return toFeatureRecord<RacerPayload>(updated);
  }

  softDeleteRacer(tenantId: string, actorId: string, id: string): void {
    const t0 = performance.now();
    const deleted = this.repo.softDelete({
      tenantId,
      id,
      nowMs: this.nowMs(),
    });
    if (!deleted) {
      throw new RacerNotFoundError(id);
    }
    this.usage.record({
      tenantId,
      actorId,
      featureId: "R36-F48",
      operation: "delete_racer",
      units: 1,
      latencyMs: Math.max(1, Math.round(performance.now() - t0)),
      statusCode: 200,
      nowMs: this.nowMs(),
    });
  }

  runRace(
    tenantId: string,
    actorId: string,
    rawInput: Partial<RunVariantRaceInput> & {
      racerId: string;
      prompt: string;
    },
    idempotencyKey?: string,
  ): RunRaceResult {
    const parsed = RunVariantRaceSchema.parse(rawInput);
    if (idempotencyKey) {
      const cached = this.raceIdemCache.get(`${tenantId}:${idempotencyKey}`);
      if (cached) {
        return { ...cached, replayed: true };
      }
    }

    const racer = this.getRacer(tenantId, parsed.racerId);
    if (!racer) {
      throw new RacerNotFoundError(parsed.racerId);
    }

    const draftMode =
      parsed.useSmallModelDraft ?? racer.payload.smallModelDraftMode;
    const t0 = performance.now();
    const raceOutput = generateSpeculativeVariants({
      prompt: parsed.prompt,
      candidateModels: racer.payload.candidateModels,
      maxVariants: parsed.maxVariants,
      smallModelDraftMode: draftMode,
      designTokens: parsed.designTokens,
    });
    const latencyMs = Math.max(1, Math.round(performance.now() - t0));
    this.breaker.recordSuccess(tenantId);

    const race = this.races.append({
      tenantId,
      racerId: racer.id,
      promptSha256: raceOutput.promptSha256,
      variantCount: raceOutput.variants.length,
      winnerModel: raceOutput.winner.model,
      winnerScore: raceOutput.winner.overallScore,
      draftModeUsed: draftMode,
      latencyMs,
      raceSha256: raceOutput.raceSha256,
      nowMs: this.nowMs(),
    });

    this.usage.record({
      tenantId,
      actorId,
      featureId: "R36-F48",
      operation: "run_variant_race",
      units: raceOutput.variants.length,
      latencyMs,
      statusCode: 200,
      nowMs: this.nowMs(),
    });

    const result: RunRaceResult = {
      race,
      variants: raceOutput.variants,
      winner: raceOutput.winner,
      localIframeCsp: raceOutput.localIframeCsp,
      tokenSavingsPct: raceOutput.tokenSavingsPct,
      replayed: false,
    };
    if (idempotencyKey) {
      this.raceIdemCache.set(`${tenantId}:${idempotencyKey}`, result);
    }
    return result;
  }

  listRaces(tenantId: string, racerId: string): VariantRaceRow[] {
    return this.races.listByRacer(tenantId, racerId);
  }
}
