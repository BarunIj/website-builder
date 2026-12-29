import crypto from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { createProdSqliteDb } from "../../src/server/prod/db_repositories";
import {
  computeStickyBucketBps,
  evaluateFlagDecision,
} from "./r16_feature_flags_controlled_rollout_sdk_adapter";
import {
  CLOUDEVENT_TYPE,
  FeatureFlagCreateSchema,
} from "./r16_feature_flags_controlled_rollout_sdk_schema";
import {
  OptimisticLockConflictError,
  R16FeatureFlagsService,
} from "./r16_feature_flags_controlled_rollout_sdk_service";

describe("R36-F25 R16 Feature Flags & Controlled Rollout SDK", () => {
  let service: R16FeatureFlagsService;

  beforeEach(() => {
    const db = createProdSqliteDb(":memory:");
    service = new R16FeatureFlagsService({ db });
  });

  it("supports flag CRUD lifecycle and create idempotency", () => {
    const created = service.createFlag({
      tenantId: "tenant-a",
      actorId: "actor-1",
      idempotencyKey: "idem-flag-1",
      input: {
        flagKey: "checkout.new_ui",
        description: "Gradual rollout for redesigned checkout",
        variants: [
          { name: "control", weightBps: 5000 },
          { name: "treatment", weightBps: 5000 },
        ],
      },
    });

    expect(created.deduplicated).toBe(false);
    expect(created.flag.version).toBe(1);
    expect(created.event.type).toBe(CLOUDEVENT_TYPE);

    const replay = service.createFlag({
      tenantId: "tenant-a",
      actorId: "actor-1",
      idempotencyKey: "idem-flag-1",
      input: {
        flagKey: "checkout.new_ui",
        description: "Duplicate attempt",
        variants: [{ name: "control", weightBps: 10000 }],
      },
    });

    expect(replay.deduplicated).toBe(true);
    expect(replay.flag.id).toBe(created.flag.id);

    const fetched = service.getFlag("tenant-a", created.flag.id);
    expect(fetched?.config.flagKey).toBe("checkout.new_ui");
    expect(service.listFlags("tenant-a")).toHaveLength(1);

    const updated = service.updateFlag({
      tenantId: "tenant-a",
      id: created.flag.id,
      patch: {
        expectedVersion: 1,
        status: "paused",
        killSwitch: true,
      },
    });

    expect(updated?.flag.version).toBe(2);
    expect(updated?.flag.status).toBe("paused");
    expect(updated?.flag.config.killSwitch).toBe(true);

    const deleted = service.softDeleteFlag({
      tenantId: "tenant-a",
      id: created.flag.id,
    });
    expect(deleted.deleted).toBe(true);
    expect(service.getFlag("tenant-a", created.flag.id)).toBeNull();
  });

  it("computes deterministic SHA-256 sticky bucketing across repeated evaluations", () => {
    const expectedBucket =
      crypto
        .createHash("sha256")
        .update("tenant-a:hero.experiment:user-42")
        .digest()
        .readUInt32BE(0) % 10000;

    const bucket1 = computeStickyBucketBps(
      "tenant-a",
      "hero.experiment",
      "user-42",
    );
    const bucket2 = computeStickyBucketBps(
      "tenant-a",
      "hero.experiment",
      "user-42",
    );

    expect(bucket1).toBe(expectedBucket);
    expect(bucket2).toBe(expectedBucket);
    expect(bucket1).toBeGreaterThanOrEqual(0);
    expect(bucket1).toBeLessThan(10000);

    service.createFlag({
      tenantId: "tenant-a",
      idempotencyKey: "idem-sticky",
      input: {
        flagKey: "hero.experiment",
        variants: [
          { name: "control", weightBps: 5000 },
          { name: "variant_b", weightBps: 5000 },
        ],
      },
    });

    const eval1 = service.evaluateFlag({
      tenantId: "tenant-a",
      input: { flagKey: "hero.experiment", subjectKey: "user-42" },
    });
    const eval2 = service.evaluateFlag({
      tenantId: "tenant-a",
      input: { flagKey: "hero.experiment", subjectKey: "user-42" },
    });

    expect(eval1.bucket).toBe(expectedBucket);
    expect(eval2.bucket).toBe(expectedBucket);
    expect(eval1.variant).toBe(eval2.variant);
    expect(eval1.evaluationLatencyMs).toBeLessThan(2);
  });

  it("applies eq, in, and prefix targeting rules in order", () => {
    const config = FeatureFlagCreateSchema.parse({
      flagKey: "pricing.experiment",
      variants: [{ name: "control", weightBps: 10000 }],
      targetingRules: [
        {
          id: "internal_eq",
          attribute: "plan",
          operator: "eq",
          values: ["enterprise"],
          forceVariant: "enterprise_beta",
        },
        {
          id: "region_in",
          attribute: "region",
          operator: "in",
          values: ["eu-west-1", "ap-south-1"],
          forceVariant: "regional_canary",
        },
        {
          id: "email_prefix",
          attribute: "email",
          operator: "prefix",
          values: ["qa+", "vip+"],
          forceVariant: "qa_override",
        },
      ],
    });

    const eqDecision = evaluateFlagDecision(config, {
      tenantId: "tenant-a",
      subjectKey: "u-1",
      attributes: { plan: "enterprise", region: "us-east-1" },
    });
    expect(eqDecision.variant).toBe("enterprise_beta");
    expect(eqDecision.ruleMatched).toBe("rule:internal_eq");

    const inDecision = evaluateFlagDecision(config, {
      tenantId: "tenant-a",
      subjectKey: "u-2",
      attributes: { plan: "starter", region: "ap-south-1" },
    });
    expect(inDecision.variant).toBe("regional_canary");
    expect(inDecision.ruleMatched).toBe("rule:region_in");

    const prefixDecision = evaluateFlagDecision(config, {
      tenantId: "tenant-a",
      subjectKey: "u-3",
      attributes: { email: "qa+tester@example.com" },
    });
    expect(prefixDecision.variant).toBe("qa_override");
    expect(prefixDecision.ruleMatched).toBe("rule:email_prefix");
  });

  it("immediately overrides evaluation when killSwitch is enabled", () => {
    const created = service.createFlag({
      tenantId: "tenant-a",
      idempotencyKey: "idem-kill",
      input: {
        flagKey: "editor.ai_assist",
        defaultVariant: "control",
        killSwitch: false,
        variants: [{ name: "enabled", weightBps: 10000 }],
        targetingRules: [
          {
            id: "allow_beta",
            attribute: "cohort",
            operator: "eq",
            values: ["beta"],
            forceVariant: "enabled",
          },
        ],
      },
    });

    const before = service.evaluateFlag({
      tenantId: "tenant-a",
      input: {
        flagKey: "editor.ai_assist",
        subjectKey: "user-99",
        attributes: { cohort: "beta" },
      },
    });
    expect(before.variant).toBe("enabled");
    expect(before.ruleMatched).toBe("rule:allow_beta");

    service.updateFlag({
      tenantId: "tenant-a",
      id: created.flag.id,
      patch: { expectedVersion: 1, killSwitch: true },
    });

    const after = service.evaluateFlag({
      tenantId: "tenant-a",
      input: {
        flagKey: "editor.ai_assist",
        subjectKey: "user-99",
        attributes: { cohort: "beta" },
        idempotencyKey: "exp-after-kill",
      },
    });
    expect(after.variant).toBe("control");
    expect(after.ruleMatched).toBe("kill_switch");
  });

  it("enforces exposure ledger idempotency", () => {
    service.createFlag({
      tenantId: "tenant-a",
      idempotencyKey: "idem-exp-flag",
      input: {
        flagKey: "banner.promo",
        variants: [{ name: "show", weightBps: 10000 }],
      },
    });

    const first = service.evaluateFlag({
      tenantId: "tenant-a",
      input: {
        flagKey: "banner.promo",
        subjectKey: "user-7",
        idempotencyKey: "exp-key-001",
      },
    });
    const second = service.evaluateFlag({
      tenantId: "tenant-a",
      input: {
        flagKey: "banner.promo",
        subjectKey: "user-7",
        idempotencyKey: "exp-key-001",
      },
    });

    expect(first.deduplicated).toBe(false);
    expect(second.deduplicated).toBe(true);
    expect(second.exposure?.id).toBe(first.exposure?.id);

    const exposures = service.listExposures("tenant-a", "banner.promo");
    expect(exposures).toHaveLength(1);
  });

  it("throws OptimisticLockConflictError on stale expectedVersion", () => {
    const created = service.createFlag({
      tenantId: "tenant-a",
      idempotencyKey: "idem-lock",
      input: {
        flagKey: "search.rerank",
        variants: [{ name: "v1", weightBps: 10000 }],
      },
    });

    service.updateFlag({
      tenantId: "tenant-a",
      id: created.flag.id,
      patch: { expectedVersion: 1, status: "paused" },
    });

    expect(() =>
      service.updateFlag({
        tenantId: "tenant-a",
        id: created.flag.id,
        patch: { expectedVersion: 1, status: "active" },
      }),
    ).toThrow(OptimisticLockConflictError);
  });

  it("enforces strict cross-tenant isolation", () => {
    const created = service.createFlag({
      tenantId: "tenant-a",
      idempotencyKey: "idem-iso",
      input: {
        flagKey: "theme.dark_mode",
        variants: [{ name: "dark", weightBps: 10000 }],
      },
    });

    service.evaluateFlag({
      tenantId: "tenant-a",
      input: { flagKey: "theme.dark_mode", subjectKey: "user-a" },
    });

    expect(service.getFlag("tenant-b", created.flag.id)).toBeNull();
    expect(service.listFlags("tenant-b")).toHaveLength(0);
    expect(
      service.updateFlag({
        tenantId: "tenant-b",
        id: created.flag.id,
        patch: { expectedVersion: 1, killSwitch: true },
      }),
    ).toBeNull();
    expect(
      service.softDeleteFlag({ tenantId: "tenant-b", id: created.flag.id })
        .deleted,
    ).toBe(false);
    expect(() =>
      service.evaluateFlag({
        tenantId: "tenant-b",
        input: { flagKey: "theme.dark_mode", subjectKey: "user-b" },
      }),
    ).toThrow();
    expect(service.listExposures("tenant-b", "theme.dark_mode")).toHaveLength(
      0,
    );
    expect(service.streamSse("tenant-b", created.flag.id)).toBe("");
  });

  it("formats SSE stream with snapshot and CloudEvent entries", () => {
    const created = service.createFlag({
      tenantId: "tenant-a",
      idempotencyKey: "idem-sse",
      input: {
        flagKey: "nav.sidebar_v2",
        variants: [{ name: "v2", weightBps: 10000 }],
      },
    });

    service.evaluateFlag({
      tenantId: "tenant-a",
      input: { flagKey: "nav.sidebar_v2", subjectKey: "user-sse" },
    });

    const sse = service.streamSse("tenant-a", created.flag.id);
    expect(sse).toContain("event: snapshot");
    expect(sse).toContain(`event: ${CLOUDEVENT_TYPE}`);
    expect(sse).toContain("nav.sidebar_v2");
    expect(sse).toContain("flag.evaluated");
    expect(sse).toContain("data: ");
  });
});
