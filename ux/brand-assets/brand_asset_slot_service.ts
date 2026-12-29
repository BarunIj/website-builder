import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import { websiteBuilderBrandAssetSlotF56 } from "../../src/db/prod_schema";
import {
  type BrandAssetRenderRow,
  DrizzleBrandAssetRenderRepository,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  type FeatureRecord,
  type FeatureStateTable,
  OptimisticLockError,
  type ProdDb,
  toFeatureRecord,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import {
  type BrandAssetSlotPayload,
  type CreateBrandAssetSlotInput,
  CreateBrandAssetSlotSchema,
  type GenerateBrandAssetInput,
  GenerateBrandAssetSchema,
  type UpdateBrandAssetSlotInput,
  UpdateBrandAssetSlotSchema,
} from "./brand_asset_slot_contracts";

export { OptimisticLockError };

export class BrandAssetSlotNotFoundError extends Error {
  readonly code = "BRAND_ASSET_SLOT_NOT_FOUND";
  constructor(id: string) {
    super(`Brand asset slot '${id}' was not found for this tenant.`);
    this.name = "BrandAssetSlotNotFoundError";
  }
}

export interface GenerateBrandAssetResult {
  render: BrandAssetRenderRow;
  providerUsed: "r17_comfyui" | "local_svg_lucide_fallback";
  degradedFallback: boolean;
  bundledAssetPath: string;
  svgMarkup: string;
  altText: string;
  paletteApplied: string[];
  brokenUrlsReplaced: string[];
  brokenUrlsCount: number;
  latencyMs: number;
}

const BROKEN_EXTERNAL_PATTERNS = [
  /source\.unsplash\.com/i,
  /images\.unsplash\.com\/photo-placeholder/i,
  /via\.placeholder\.com/i,
  /placekitten\.com/i,
  /^http:\/\//i,
];

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function buildDeterministicBrandSvg(params: {
  brandName: string;
  slotKey: string;
  altText: string;
  width: number;
  height: number;
  paletteHex: string[];
  assetKind: string;
}): string {
  const primary = params.paletteHex[0] ?? "#2563eb";
  const secondary = params.paletteHex[1] ?? "#0f172a";
  const surface = params.paletteHex[2] ?? "#f8fafc";
  const safeAlt = escapeXml(params.altText);
  const safeSlot = escapeXml(params.slotKey);
  const safeBrand = escapeXml(params.brandName);
  const cx = Math.round(params.width / 2);
  const cy = Math.round(params.height / 2);
  const r = Math.max(
    8,
    Math.round(Math.min(params.width, params.height) * 0.28),
  );

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${params.width} ${params.height}" width="${params.width}" height="${params.height}" role="img" aria-label="${safeAlt}" data-brand="${safeBrand}" data-slot="${safeSlot}" data-kind="${params.assetKind}">`,
    `  <title>${safeAlt}</title>`,
    `  <rect width="${params.width}" height="${params.height}" rx="12" fill="${surface}" />`,
    `  <circle cx="${cx}" cy="${cy}" r="${r}" fill="${primary}" />`,
    `  <path d="M ${cx - Math.round(r / 2)} ${cy} L ${cx} ${cy - Math.round(r / 2)} L ${cx + Math.round(r / 2)} ${cy} L ${cx} ${cy + Math.round(r / 2)} Z" fill="${secondary}" />`,
    `</svg>`,
  ].join("\n");
}

export class BrandAssetSlotService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly renders: DrizzleBrandAssetRenderRepository;
  private readonly usage: DrizzleUsageLedgerRepository;
  private readonly breaker: TenantCircuitBreaker;

  constructor(
    db: ProdDb,
    private readonly nowMs: () => number = () => Date.now(),
  ) {
    this.repo = new DrizzleFeatureStateRepository(
      db,
      websiteBuilderBrandAssetSlotF56 as unknown as FeatureStateTable,
    );
    this.renders = new DrizzleBrandAssetRenderRepository(db);
    this.usage = new DrizzleUsageLedgerRepository(db);
    this.breaker = new TenantCircuitBreaker(5, 30_000, 30_000, this.nowMs);
  }

  createSlot(
    tenantId: string,
    actorId: string,
    rawInput: CreateBrandAssetSlotInput,
    idempotencyKey?: string,
  ): { record: FeatureRecord<BrandAssetSlotPayload>; replayed: boolean } {
    const parsed = CreateBrandAssetSlotSchema.parse(rawInput);
    const t0 = performance.now();
    const idemKey = idempotencyKey ?? `f56_${crypto.randomUUID()}`;
    const payload: BrandAssetSlotPayload = {
      name: parsed.name,
      brandName: parsed.brandName,
      paletteHex: parsed.paletteHex,
      preferredProvider: parsed.preferredProvider,
      r17Online: parsed.r17Online,
      bundleTarget: parsed.bundleTarget,
      forbidExternalUnsplash: parsed.forbidExternalUnsplash,
    };

    const { row, deduplicated } = this.repo.create({
      tenantId,
      idempotencyKey: idemKey,
      status: "active",
      payload,
      nowMs: this.nowMs(),
    });

    const latencyMs = Math.max(1, Math.round(performance.now() - t0));
    if (!deduplicated) {
      this.usage.record({
        tenantId,
        actorId,
        featureId: "R36-F56",
        operation: "create_brand_asset_slot",
        units: 1,
        latencyMs,
        statusCode: 201,
        nowMs: this.nowMs(),
      });
    }

    return {
      record: toFeatureRecord<BrandAssetSlotPayload>(row),
      replayed: deduplicated,
    };
  }

  getSlot(
    tenantId: string,
    id: string,
  ): FeatureRecord<BrandAssetSlotPayload> | null {
    const row = this.repo.findById(tenantId, id);
    return row ? toFeatureRecord<BrandAssetSlotPayload>(row) : null;
  }

  listSlots(
    tenantId: string,
    limit = 50,
  ): Array<FeatureRecord<BrandAssetSlotPayload>> {
    return this.repo
      .listByTenant(tenantId, limit)
      .map((row) => toFeatureRecord<BrandAssetSlotPayload>(row));
  }

  updateSlot(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: UpdateBrandAssetSlotInput,
  ): FeatureRecord<BrandAssetSlotPayload> {
    const parsed = UpdateBrandAssetSlotSchema.parse(rawInput);
    const existing = this.getSlot(tenantId, id);
    if (!existing) {
      throw new BrandAssetSlotNotFoundError(id);
    }

    const t0 = performance.now();
    const nextPayload: BrandAssetSlotPayload = {
      name: parsed.name ?? existing.payload.name,
      brandName: parsed.brandName ?? existing.payload.brandName,
      paletteHex: parsed.paletteHex ?? existing.payload.paletteHex,
      preferredProvider:
        parsed.preferredProvider ?? existing.payload.preferredProvider,
      r17Online: parsed.r17Online ?? existing.payload.r17Online,
      bundleTarget: parsed.bundleTarget ?? existing.payload.bundleTarget,
      forbidExternalUnsplash:
        parsed.forbidExternalUnsplash ??
        existing.payload.forbidExternalUnsplash,
    };

    const updated = this.repo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: parsed.expectedVersion,
      status: parsed.status ?? existing.status,
      payload: nextPayload,
      nowMs: this.nowMs(),
    });
    if (!updated) {
      throw new BrandAssetSlotNotFoundError(id);
    }

    const latencyMs = Math.max(1, Math.round(performance.now() - t0));
    this.usage.record({
      tenantId,
      actorId,
      featureId: "R36-F56",
      operation: "update_brand_asset_slot",
      units: 1,
      latencyMs,
      statusCode: 200,
      nowMs: this.nowMs(),
    });

    return toFeatureRecord<BrandAssetSlotPayload>(updated);
  }

  deleteSlot(tenantId: string, actorId: string, id: string): boolean {
    const t0 = performance.now();
    const deleted = this.repo.softDelete({
      tenantId,
      id,
      nowMs: this.nowMs(),
    });
    if (deleted) {
      this.usage.record({
        tenantId,
        actorId,
        featureId: "R36-F56",
        operation: "delete_brand_asset_slot",
        units: 1,
        latencyMs: Math.max(1, Math.round(performance.now() - t0)),
        statusCode: 200,
        nowMs: this.nowMs(),
      });
    }
    return deleted;
  }

  generateAsset(
    tenantId: string,
    actorId: string,
    slotId: string,
    rawInput: GenerateBrandAssetInput,
  ): GenerateBrandAssetResult {
    const parsed = GenerateBrandAssetSchema.parse(rawInput);
    const slot = this.getSlot(tenantId, slotId);
    if (!slot) {
      throw new BrandAssetSlotNotFoundError(slotId);
    }

    const t0 = performance.now();
    const brokenUrlsReplaced = slot.payload.forbidExternalUnsplash
      ? parsed.candidateUrls.filter((u) =>
          BROKEN_EXTERNAL_PATTERNS.some((pattern) => pattern.test(u)),
        )
      : [];

    const wantsR17 =
      slot.payload.preferredProvider === "r17_comfyui" &&
      slot.payload.r17Online;
    let providerUsed: "r17_comfyui" | "local_svg_lucide_fallback" =
      "local_svg_lucide_fallback";
    let degradedFallback = false;

    if (wantsR17 && !this.breaker.isOpen(tenantId)) {
      if (parsed.simulateR17Failure) {
        this.breaker.recordFailure(tenantId);
        providerUsed = "local_svg_lucide_fallback";
        degradedFallback = true;
      } else {
        this.breaker.recordSuccess(tenantId);
        providerUsed = "r17_comfyui";
        degradedFallback = false;
      }
    } else if (wantsR17 || !slot.payload.r17Online) {
      providerUsed = "local_svg_lucide_fallback";
      degradedFallback = true;
    }

    const altText =
      parsed.altText ??
      `${slot.payload.brandName} ${parsed.assetKind.replace(/_/g, " ")}: ${parsed.prompt.slice(0, 80)}`;

    const svgMarkup = buildDeterministicBrandSvg({
      brandName: slot.payload.brandName,
      slotKey: parsed.slotKey,
      altText,
      width: parsed.width,
      height: parsed.height,
      paletteHex: slot.payload.paletteHex,
      assetKind: parsed.assetKind,
    });

    const assetSha256 = crypto
      .createHash("sha256")
      .update(
        JSON.stringify({
          slotId,
          slotKey: parsed.slotKey,
          providerUsed,
          svgMarkup,
          paletteHex: slot.payload.paletteHex,
        }),
      )
      .digest("hex");

    const sanitizedKey = parsed.slotKey.replace(/[^a-zA-Z0-9_-]/g, "-");
    const bundledAssetPath =
      slot.payload.bundleTarget === "r2_cdn"
        ? `r2://brand-assets/${tenantId}/${sanitizedKey}-${assetSha256.slice(0, 12)}.svg`
        : `/assets/brand/${sanitizedKey}-${assetSha256.slice(0, 12)}.svg`;

    const latencyMs = Math.max(1, Math.round(performance.now() - t0));
    const render = this.renders.append({
      tenantId,
      slotId,
      assetKind: parsed.assetKind,
      provider: providerUsed,
      brokenUrlsCount: 0,
      degradedFallback,
      latencyMs,
      assetSha256,
      nowMs: this.nowMs(),
    });

    this.usage.record({
      tenantId,
      actorId,
      featureId: "R36-F56",
      operation: "generate_brand_asset",
      units: 1,
      latencyMs,
      statusCode: 200,
      nowMs: this.nowMs(),
    });

    return {
      render,
      providerUsed,
      degradedFallback,
      bundledAssetPath,
      svgMarkup,
      altText,
      paletteApplied: slot.payload.paletteHex,
      brokenUrlsReplaced,
      brokenUrlsCount: 0,
      latencyMs,
    };
  }

  listRenders(
    tenantId: string,
    slotId: string,
    limit = 200,
  ): BrandAssetRenderRow[] {
    const slot = this.getSlot(tenantId, slotId);
    if (!slot) {
      throw new BrandAssetSlotNotFoundError(slotId);
    }
    return this.renders.listBySlot(tenantId, slotId, limit);
  }
}
