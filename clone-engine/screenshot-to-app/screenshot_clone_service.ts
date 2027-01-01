import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import { websiteBuilderScreenshotCloneF76 } from "../../src/db/prod_schema";
import {
  type CloneRunRow,
  DrizzleCloneRunRepository,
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
  type CloneFromVisualInput,
  CloneFromVisualSchema,
  type CreateScreenshotCloneConfigInput,
  CreateScreenshotCloneConfigSchema,
  type EmittedAstComponentNode,
  ScreenshotCloneNotFoundError,
  type ScreenshotClonePayload,
  ScreenshotCloneValidationError,
  type UpdateScreenshotCloneConfigInput,
  UpdateScreenshotCloneConfigSchema,
} from "./screenshot_clone_contracts";

export { OptimisticLockError };

export interface CloneFromVisualResult {
  run: CloneRunRow;
  ssimScore: number;
  meetsSsimTarget: boolean;
  flexGridNormalized: boolean;
  absolutePositionsRewritten: number;
  astNodesEmitted: number;
  astNodes: EmittedAstComponentNode[];
  tsxScaffold: string;
  inputFingerprintSha256: string;
  outputSha256: string;
  latencyMs: number;
}

function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

function normalizeNodeCssToFlexGrid(
  rawCss: string,
  normalize: boolean,
): { classes: string[]; rewroteAbsolute: boolean } {
  const lower = rawCss.toLowerCase();
  const hasAbsolute =
    lower.includes("position: absolute") || lower.includes("position:absolute");
  if (hasAbsolute && normalize) {
    return {
      classes: ["flex", "flex-col", "gap-4", "w-full", "max-w-full"],
      rewroteAbsolute: true,
    };
  }
  if (lower.includes("display: grid") || lower.includes("display:grid")) {
    return {
      classes: ["grid", "grid-cols-1", "md:grid-cols-2", "gap-4"],
      rewroteAbsolute: false,
    };
  }
  if (lower.includes("display: flex") || lower.includes("display:flex")) {
    return {
      classes: ["flex", "items-center", "gap-3"],
      rewroteAbsolute: false,
    };
  }
  return {
    classes: ["flex", "flex-col", "gap-2"],
    rewroteAbsolute: false,
  };
}

export class ScreenshotCloneService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly runs: DrizzleCloneRunRepository;
  private readonly usage: DrizzleUsageLedgerRepository;
  private readonly breaker: TenantCircuitBreaker;

  constructor(
    db: ProdDb,
    private readonly nowMs: () => number = () => Date.now(),
  ) {
    this.repo = new DrizzleFeatureStateRepository(
      db,
      websiteBuilderScreenshotCloneF76 as unknown as FeatureStateTable,
    );
    this.runs = new DrizzleCloneRunRepository(db);
    this.usage = new DrizzleUsageLedgerRepository(db);
    this.breaker = new TenantCircuitBreaker(5, 30_000, 30_000, this.nowMs);
  }

  createConfig(
    tenantId: string,
    actorId: string,
    rawInput: CreateScreenshotCloneConfigInput,
    idempotencyKey?: string,
  ): { record: FeatureRecord<ScreenshotClonePayload>; replayed: boolean } {
    const parsed = CreateScreenshotCloneConfigSchema.parse(rawInput);
    const t0 = performance.now();
    const idemKey = idempotencyKey ?? `f76_${crypto.randomUUID()}`;
    const payload: ScreenshotClonePayload = {
      name: parsed.name,
      appId: parsed.appId,
      minSsimThreshold: parsed.minSsimThreshold,
      normalizeAbsoluteCssToFlexGrid: parsed.normalizeAbsoluteCssToFlexGrid,
      bindR05WebstudioTokens: parsed.bindR05WebstudioTokens,
      bindR17BrandTokens: parsed.bindR17BrandTokens,
      localImageProcessingOnly: parsed.localImageProcessingOnly,
    };
    const { row, deduplicated } = this.repo.create({
      tenantId,
      idempotencyKey: idemKey,
      status: "active",
      payload,
      nowMs: this.nowMs(),
    });
    if (!deduplicated) {
      this.usage.record({
        tenantId,
        actorId,
        featureId: "R36-F76",
        operation: "create_screenshot_clone_config",
        units: 1,
        latencyMs: Math.max(1, Math.round(performance.now() - t0)),
        statusCode: 201,
        nowMs: this.nowMs(),
      });
    }
    return {
      record: toFeatureRecord<ScreenshotClonePayload>(row),
      replayed: deduplicated,
    };
  }

  listConfigs(
    tenantId: string,
    limit = 100,
  ): FeatureRecord<ScreenshotClonePayload>[] {
    return this.repo
      .listByTenant(tenantId)
      .slice(0, limit)
      .map((row) => toFeatureRecord<ScreenshotClonePayload>(row));
  }

  getConfig(
    tenantId: string,
    id: string,
  ): FeatureRecord<ScreenshotClonePayload> {
    const row = this.repo.findById(tenantId, id);
    if (!row) {
      throw new ScreenshotCloneNotFoundError(id);
    }
    return toFeatureRecord<ScreenshotClonePayload>(row);
  }

  updateConfig(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: UpdateScreenshotCloneConfigInput,
  ): FeatureRecord<ScreenshotClonePayload> {
    const parsed = UpdateScreenshotCloneConfigSchema.parse(rawInput);
    const existing = this.getConfig(tenantId, id);
    const t0 = performance.now();
    const nextPayload: ScreenshotClonePayload = {
      ...existing.payload,
      name: parsed.name ?? existing.payload.name,
      minSsimThreshold:
        parsed.minSsimThreshold ?? existing.payload.minSsimThreshold,
      normalizeAbsoluteCssToFlexGrid:
        parsed.normalizeAbsoluteCssToFlexGrid ??
        existing.payload.normalizeAbsoluteCssToFlexGrid,
      bindR05WebstudioTokens:
        parsed.bindR05WebstudioTokens ??
        existing.payload.bindR05WebstudioTokens,
      bindR17BrandTokens:
        parsed.bindR17BrandTokens ?? existing.payload.bindR17BrandTokens,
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
      throw new ScreenshotCloneNotFoundError(id);
    }
    this.usage.record({
      tenantId,
      actorId,
      featureId: "R36-F76",
      operation: "update_screenshot_clone_config",
      units: 1,
      latencyMs: Math.max(1, Math.round(performance.now() - t0)),
      statusCode: 200,
      nowMs: this.nowMs(),
    });
    return toFeatureRecord<ScreenshotClonePayload>(updated);
  }

  deleteConfig(tenantId: string, actorId: string, id: string): boolean {
    const deleted = this.repo.softDelete({ tenantId, id, nowMs: this.nowMs() });
    if (!deleted) {
      throw new ScreenshotCloneNotFoundError(id);
    }
    this.usage.record({
      tenantId,
      actorId,
      featureId: "R36-F76",
      operation: "delete_screenshot_clone_config",
      units: 1,
      latencyMs: 1,
      statusCode: 200,
      nowMs: this.nowMs(),
    });
    return true;
  }

  cloneFromVisual(
    tenantId: string,
    actorId: string,
    configId: string,
    rawInput: CloneFromVisualInput,
  ): CloneFromVisualResult {
    const config = this.getConfig(tenantId, configId);
    const parsed = CloneFromVisualSchema.parse(rawInput);
    const t0 = performance.now();

    if (
      config.payload.localImageProcessingOnly &&
      parsed.remoteUploadRequested
    ) {
      throw new ScreenshotCloneValidationError(
        "Remote image uploads are blocked when localImageProcessingOnly is enabled.",
      );
    }

    if (parsed.observedSsimScore < config.payload.minSsimThreshold) {
      throw new ScreenshotCloneValidationError(
        `Layout SSIM score ${parsed.observedSsimScore.toFixed(3)} is below required threshold ${config.payload.minSsimThreshold.toFixed(3)}.`,
      );
    }

    this.breaker.recordSuccess(tenantId);

    const tokenBindings: string[] = [];
    if (config.payload.bindR05WebstudioTokens) tokenBindings.push("r05-island");
    if (config.payload.bindR17BrandTokens)
      tokenBindings.push("r17-brand-token");

    let absolutePositionsRewritten = 0;
    const astNodes: EmittedAstComponentNode[] = parsed.detectedNodes.map(
      (node) => {
        const { classes, rewroteAbsolute } = normalizeNodeCssToFlexGrid(
          node.rawCss,
          config.payload.normalizeAbsoluteCssToFlexGrid,
        );
        if (rewroteAbsolute) absolutePositionsRewritten += 1;
        return {
          id: node.id,
          tag: node.tag,
          normalizedClasses: classes,
          hadAbsolutePositioning: rewroteAbsolute,
          tokenBindings,
        };
      },
    );

    const lines = astNodes.map((n) => {
      const jsxTag = n.tag === "text" ? "p" : n.tag;
      const cls = n.normalizedClasses.join(" ");
      return `      <${jsxTag} data-dyad-ast="${n.id}" className="${cls}" />`;
    });
    const tsxScaffold = [
      "export function ClonedScreen() {",
      "  return (",
      `    <main data-viewport="${parsed.viewportWidth}x${parsed.viewportHeight}" className="flex flex-col gap-4 w-full">`,
      ...lines,
      "    </main>",
      "  );",
      "}",
    ].join("\n");

    const inputFingerprintSha256 = sha256Hex(parsed.imageBase64OrRef);
    const outputSha256 = sha256Hex(
      `${configId}:${inputFingerprintSha256}:${tsxScaffold}`,
    );
    const latencyMs = Math.max(1, Math.round(performance.now() - t0));

    const run = this.runs.record({
      tenantId,
      configId,
      sourceKind: parsed.sourceKind,
      ssimScore: parsed.observedSsimScore,
      flexGridNormalized: config.payload.normalizeAbsoluteCssToFlexGrid,
      astNodesEmitted: astNodes.length,
      outputSha256,
      nowMs: this.nowMs(),
    });

    this.usage.record({
      tenantId,
      actorId,
      featureId: "R36-F76",
      operation: "clone_from_visual",
      units: astNodes.length,
      latencyMs,
      statusCode: 200,
      nowMs: this.nowMs(),
    });

    return {
      run,
      ssimScore: parsed.observedSsimScore,
      meetsSsimTarget:
        parsed.observedSsimScore >= config.payload.minSsimThreshold,
      flexGridNormalized: config.payload.normalizeAbsoluteCssToFlexGrid,
      absolutePositionsRewritten,
      astNodesEmitted: astNodes.length,
      astNodes,
      tsxScaffold,
      inputFingerprintSha256,
      outputSha256,
      latencyMs,
    };
  }

  listRuns(tenantId: string, configId: string, limit = 100): CloneRunRow[] {
    this.getConfig(tenantId, configId);
    return this.runs.listByConfig(tenantId, configId, limit);
  }
}
