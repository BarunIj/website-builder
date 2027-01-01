import { describe, expect, it } from "vitest";
import { createProdSqliteDb } from "../../src/server/prod/db_repositories";
import {
  ScreenshotCloneNotFoundError,
  ScreenshotCloneValidationError,
} from "./screenshot_clone_contracts";
import {
  OptimisticLockError,
  ScreenshotCloneService,
} from "./screenshot_clone_service";

function makeSvc() {
  const db = createProdSqliteDb(":memory:");
  let clock = 1_700_000_000_000;
  const service = new ScreenshotCloneService(db, () => {
    clock += 10;
    return clock;
  });
  return { service };
}

describe("R36-F76 ScreenshotCloneService", () => {
  it("normalizes absolute CSS to Flex/Grid and emits AST-tagged TSX meeting SSIM target", () => {
    const { service } = makeSvc();
    const { record } = service.createConfig(
      "tenant-a",
      "actor-1",
      {
        name: "Landing Clone",
        minSsimThreshold: 0.88,
      },
      "idem-f76-1",
    );

    const replay = service.createConfig(
      "tenant-a",
      "actor-1",
      { name: "Landing Clone", minSsimThreshold: 0.88 },
      "idem-f76-1",
    );
    expect(replay.replayed).toBe(true);
    expect(replay.record.id).toBe(record.id);

    const result = service.cloneFromVisual("tenant-a", "actor-1", record.id, {
      sourceKind: "figma_frame",
      imageBase64OrRef: "local://figma/hero-v1.png",
      observedSsimScore: 0.93,
      detectedNodes: [
        {
          id: "hero-box",
          tag: "section",
          rawCss: "position: absolute; top: 120px; left: 40px;",
        },
        {
          id: "cta-btn",
          tag: "button",
          rawCss: "display: flex;",
        },
      ],
    });

    expect(result.meetsSsimTarget).toBe(true);
    expect(result.absolutePositionsRewritten).toBe(1);
    expect(result.astNodesEmitted).toBe(2);
    expect(result.tsxScaffold).toContain('data-dyad-ast="hero-box"');
    expect(result.tsxScaffold).toContain("flex flex-col");
    expect(result.outputSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(service.listRuns("tenant-a", record.id)).toHaveLength(1);
  });

  it("rejects below-threshold SSIM scores and remote image uploads", () => {
    const { service } = makeSvc();
    const { record } = service.createConfig("tenant-a", "actor-1", {
      name: "Strict Local Clone",
      minSsimThreshold: 0.88,
      localImageProcessingOnly: true,
    });

    expect(() =>
      service.cloneFromVisual("tenant-a", "actor-1", record.id, {
        imageBase64OrRef: "local://low-ssim.png",
        observedSsimScore: 0.72,
        detectedNodes: [{ id: "n1", tag: "div", rawCss: "" }],
      }),
    ).toThrow(ScreenshotCloneValidationError);

    expect(() =>
      service.cloneFromVisual("tenant-a", "actor-1", record.id, {
        imageBase64OrRef: "https://external.invalid/ui.png",
        observedSsimScore: 0.95,
        remoteUploadRequested: true,
        detectedNodes: [{ id: "n1", tag: "div", rawCss: "" }],
      }),
    ).toThrow(ScreenshotCloneValidationError);
  });

  it("enforces tenant isolation and optimistic locking", () => {
    const { service } = makeSvc();
    const { record } = service.createConfig("tenant-a", "actor-1", {
      name: "Tenant A Clone",
    });

    expect(() => service.getConfig("tenant-b", record.id)).toThrow(
      ScreenshotCloneNotFoundError,
    );
    expect(() =>
      service.updateConfig("tenant-a", "actor-1", record.id, {
        name: "Stale Update",
        expectedVersion: 99,
      }),
    ).toThrow(OptimisticLockError);

    const updated = service.updateConfig("tenant-a", "actor-1", record.id, {
      name: "Updated Clone",
      expectedVersion: 1,
    });
    expect(updated.version).toBe(2);
    expect(service.deleteConfig("tenant-a", "actor-1", record.id)).toBe(true);
    expect(() => service.getConfig("tenant-a", record.id)).toThrow(
      ScreenshotCloneNotFoundError,
    );
  });
});
