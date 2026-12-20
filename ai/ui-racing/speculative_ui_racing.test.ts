import { describe, expect, it } from "vitest";
import { createProdSqliteDb } from "../../src/server/prod/db_repositories";
import { generateSpeculativeVariants } from "./speculative_ui_racing_adapter";
import { LOCAL_IFRAME_CSP_HEADER } from "./speculative_ui_racing_schema";
import {
  OptimisticLockError,
  RacerNotFoundError,
  SpeculativeUiRacingService,
} from "./speculative_ui_racing_service";

function createTestService() {
  let clock = 1_760_000_000_000;
  const db = createProdSqliteDb(":memory:");
  const service = new SpeculativeUiRacingService(db, () => {
    clock += 5;
    return clock;
  });
  return service;
}

describe("R36-F48 Speculative UI Variant Racing", () => {
  it("creates, reads, updates, lists, and soft-deletes a racer", () => {
    const service = createTestService();
    const { record, replayed } = service.createRacer("tenant-a", "actor-1", {
      name: "Landing Page Racer",
      candidateModels: [
        "r38-fast-draft-a",
        "r38-fast-draft-b",
        "r38-fast-draft-c",
      ],
      smallModelDraftMode: true,
      r16FlagKey: "ui_speculative_race_v1",
      iframeSandboxPolicy: "allow-scripts",
    });

    expect(replayed).toBe(false);
    expect(record.version).toBe(1);
    expect(service.getRacer("tenant-a", record.id)?.payload.name).toBe(
      "Landing Page Racer",
    );
    expect(service.listRacers("tenant-a")).toHaveLength(1);

    const updated = service.updateRacer("tenant-a", "actor-1", record.id, {
      name: "Landing Page Racer v2",
      status: "paused",
      expectedVersion: 1,
    });
    expect(updated.version).toBe(2);
    expect(updated.payload.status).toBe("paused");

    service.softDeleteRacer("tenant-a", "actor-1", record.id);
    expect(service.getRacer("tenant-a", record.id)).toBeNull();
    expect(service.listRacers("tenant-a")).toHaveLength(0);
  });

  it("enforces strict tenant isolation", () => {
    const service = createTestService();
    const created = service.createRacer("tenant-a", "actor-1", {
      name: "Tenant A Racer",
      candidateModels: ["r38-fast-draft-a", "r38-fast-draft-b"],
      smallModelDraftMode: true,
      r16FlagKey: "ui_speculative_race_v1",
      iframeSandboxPolicy: "allow-scripts",
    });

    expect(service.getRacer("tenant-b", created.record.id)).toBeNull();
    expect(service.listRacers("tenant-b")).toHaveLength(0);
    expect(() =>
      service.updateRacer("tenant-b", "actor-2", created.record.id, {
        name: "Hijack",
        expectedVersion: 1,
      }),
    ).toThrow(RacerNotFoundError);
  });

  it("replays createRacer calls with identical idempotency keys", () => {
    const service = createTestService();
    const first = service.createRacer(
      "tenant-a",
      "actor-1",
      {
        name: "Idempotent Racer",
        candidateModels: ["r38-fast-draft-a", "r38-fast-draft-b"],
        smallModelDraftMode: true,
        r16FlagKey: "ui_speculative_race_v1",
        iframeSandboxPolicy: "allow-scripts",
      },
      "idem-create-1",
    );
    const second = service.createRacer(
      "tenant-a",
      "actor-1",
      {
        name: "Idempotent Racer",
        candidateModels: ["r38-fast-draft-a", "r38-fast-draft-b"],
        smallModelDraftMode: true,
        r16FlagKey: "ui_speculative_race_v1",
        iframeSandboxPolicy: "allow-scripts",
      },
      "idem-create-1",
    );

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.record.id).toBe(first.record.id);
    expect(service.listRacers("tenant-a")).toHaveLength(1);
  });

  it("throws OptimisticLockError on version mismatch", () => {
    const service = createTestService();
    const { record } = service.createRacer("tenant-a", "actor-1", {
      name: "Locked Racer",
      candidateModels: ["r38-fast-draft-a", "r38-fast-draft-b"],
      smallModelDraftMode: true,
      r16FlagKey: "ui_speculative_race_v1",
      iframeSandboxPolicy: "allow-scripts",
    });

    service.updateRacer("tenant-a", "actor-1", record.id, {
      name: "Updated First",
      expectedVersion: 1,
    });

    expect(() =>
      service.updateRacer("tenant-a", "actor-1", record.id, {
        name: "Stale Write",
        expectedVersion: 1,
      }),
    ).toThrow(OptimisticLockError);
  });

  it("runs a deterministic 3-model variant race and persists the winner", () => {
    const service = createTestService();
    const { record } = service.createRacer("tenant-a", "actor-1", {
      name: "3-Model Racer",
      candidateModels: [
        "r38-fast-draft-a",
        "r38-fast-draft-b",
        "r38-fast-draft-c",
      ],
      smallModelDraftMode: true,
      r16FlagKey: "ui_speculative_race_v1",
      iframeSandboxPolicy: "allow-scripts",
    });

    const first = service.runRace("tenant-a", "actor-1", {
      racerId: record.id,
      prompt: "Build a pricing hero section with three plans.",
      designTokens: { primary: "#2563eb", radius: "12px" },
      maxVariants: 3,
    });
    const second = service.runRace("tenant-a", "actor-1", {
      racerId: record.id,
      prompt: "Build a pricing hero section with three plans.",
      designTokens: { primary: "#2563eb", radius: "12px" },
      maxVariants: 3,
    });

    expect(first.variants).toHaveLength(3);
    expect(first.variants.map((v) => v.archetype)).toEqual([
      "bento-grid",
      "editorial-split",
      "minimal-card",
    ]);
    expect(first.winner.model).toBe(second.winner.model);
    expect(first.winner.overallScore).toBe(second.winner.overallScore);
    expect(first.race.raceSha256).toBe(second.race.raceSha256);

    const history = service.listRaces("tenant-a", record.id);
    expect(history).toHaveLength(2);
    expect(history[0]?.winnerModel).toBe(first.winner.model);
  });

  it("replays runRace calls with identical idempotency keys", () => {
    const service = createTestService();
    const { record } = service.createRacer("tenant-a", "actor-1", {
      name: "Idempotent Race Runner",
      candidateModels: [
        "r38-fast-draft-a",
        "r38-fast-draft-b",
        "r38-fast-draft-c",
      ],
      smallModelDraftMode: true,
      r16FlagKey: "ui_speculative_race_v1",
      iframeSandboxPolicy: "allow-scripts",
    });

    const first = service.runRace(
      "tenant-a",
      "actor-1",
      {
        racerId: record.id,
        prompt: "Dashboard overview cards",
        maxVariants: 3,
      },
      "idem-race-1",
    );
    const second = service.runRace(
      "tenant-a",
      "actor-1",
      {
        racerId: record.id,
        prompt: "Dashboard overview cards",
        maxVariants: 3,
      },
      "idem-race-1",
    );

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.race.raceSha256).toBe(first.race.raceSha256);
    expect(service.listRaces("tenant-a", record.id)).toHaveLength(1);
  });

  it("saves ~65% tokens when smallModelDraftMode is enabled", () => {
    const draftRun = generateSpeculativeVariants({
      prompt: "SaaS onboarding checklist",
      candidateModels: [
        "r38-fast-draft-a",
        "r38-fast-draft-b",
        "r38-fast-draft-c",
      ],
      smallModelDraftMode: true,
      maxVariants: 3,
    });
    const fullRun = generateSpeculativeVariants({
      prompt: "SaaS onboarding checklist",
      candidateModels: [
        "r38-fast-draft-a",
        "r38-fast-draft-b",
        "r38-fast-draft-c",
      ],
      smallModelDraftMode: false,
      maxVariants: 3,
    });

    expect(draftRun.tokenSavingsPct).toBeGreaterThanOrEqual(64);
    expect(draftRun.tokenSavingsPct).toBeLessThanOrEqual(66);
    expect(fullRun.tokenSavingsPct).toBe(0);
  });

  it("applies the local-only iframe CSP header to every generated variant", () => {
    const result = generateSpeculativeVariants({
      prompt: "Interactive FAQ accordion",
      candidateModels: ["r38-fast-draft-a", "r38-fast-draft-b"],
      smallModelDraftMode: true,
      maxVariants: 2,
    });

    expect(result.localIframeCsp).toBe(LOCAL_IFRAME_CSP_HEADER);
    for (const variant of result.variants) {
      expect(variant.iframeCsp).toBe(LOCAL_IFRAME_CSP_HEADER);
      expect(variant.html).toContain("default-src &#39;none&#39;");
      expect(variant.iframeSandboxPolicy).toBe("allow-scripts");
    }
  });

  it("throws RacerNotFoundError on missing racer for update, delete, and runRace", () => {
    const service = createTestService();

    expect(() =>
      service.updateRacer("tenant-a", "actor-1", "missing-id", {
        name: "Nope",
        expectedVersion: 1,
      }),
    ).toThrow(RacerNotFoundError);

    expect(() =>
      service.softDeleteRacer("tenant-a", "actor-1", "missing-id"),
    ).toThrow(RacerNotFoundError);

    expect(() =>
      service.runRace("tenant-a", "actor-1", {
        racerId: "missing-id",
        prompt: "Test prompt",
        maxVariants: 3,
      }),
    ).toThrow(RacerNotFoundError);
  });
});
