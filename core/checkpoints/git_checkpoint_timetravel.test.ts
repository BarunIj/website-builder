import { describe, expect, it } from "vitest";
import { createProdSqliteDb } from "../../src/server/prod/db_repositories";
import {
  GitCheckpointTimetravelService,
  OptimisticLockError,
  SnapshotNotFoundError,
  TimelineNotFoundError,
} from "./git_checkpoint_timetravel_service";

function createTestService() {
  const db = createProdSqliteDb(":memory:");
  let tick = 1_700_000_000_000;
  const service = new GitCheckpointTimetravelService(db, () => tick++);
  return { service };
}

describe("GitCheckpointTimetravelService (R36-F47)", () => {
  it("supports timeline create, read, list, update, and soft-delete CRUD", () => {
    const { service } = createTestService();
    const { record, replayed } = service.createTimeline("tenant-a", "user-1", {
      name: "Landing Page",
      repoRoot: "/workspace/site",
    });

    expect(replayed).toBe(false);
    expect(record.version).toBe(1);
    expect(record.payload.shadowRefPrefix).toBe("refs/wb-checkpoints");
    expect(record.payload.compressionCodec).toBe("zstd-delta");
    expect(record.payload.restoreSloMs).toBe(80);

    const fetched = service.getTimeline("tenant-a", record.id);
    expect(fetched?.id).toBe(record.id);
    expect(service.listTimelines("tenant-a")).toHaveLength(1);

    const updated = service.updateTimeline("tenant-a", "user-1", record.id, {
      name: "Landing Page v2",
      status: "paused",
      compressionCodec: "raw",
      maxSnapshots: 500,
      expectedVersion: record.version,
    });
    expect(updated.version).toBe(2);
    expect(updated.name).toBe("Landing Page v2");
    expect(updated.status).toBe("paused");
    expect(updated.payload.compressionCodec).toBe("raw");
    expect(updated.payload.maxSnapshots).toBe(500);

    service.softDeleteTimeline("tenant-a", "user-1", record.id);
    expect(service.getTimeline("tenant-a", record.id)).toBeNull();
    expect(service.listTimelines("tenant-a")).toHaveLength(0);
  });

  it("enforces strict tenant isolation for timelines and checkpoints", () => {
    const { service } = createTestService();
    const { record: tlA } = service.createTimeline("tenant-a", "user-a", {
      name: "Tenant A Timeline",
      repoRoot: "/repo/a",
    });
    const { snapshot } = service.createCheckpoint("tenant-a", "user-a", {
      timelineId: tlA.id,
      label: "Initial",
      files: [{ path: "index.html", content: "<h1>Hello A</h1>" }],
    });

    expect(service.getTimeline("tenant-b", tlA.id)).toBeNull();
    expect(service.listTimelines("tenant-b")).toHaveLength(0);
    expect(service.listCheckpoints("tenant-b", tlA.id)).toHaveLength(0);
    expect(() =>
      service.restoreCheckpoint("tenant-b", "user-b", {
        timelineId: tlA.id,
        snapshotId: snapshot.id,
      }),
    ).toThrow(TimelineNotFoundError);
  });

  it("replays idempotent timeline creation requests without duplicating records", () => {
    const { service } = createTestService();
    const first = service.createTimeline(
      "tenant-a",
      "user-1",
      { name: "Main", repoRoot: "/repo/main" },
      "idem-tl-1",
    );
    const second = service.createTimeline(
      "tenant-a",
      "user-1",
      { name: "Main", repoRoot: "/repo/main" },
      "idem-tl-1",
    );

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.record.id).toBe(first.record.id);
    expect(service.listTimelines("tenant-a")).toHaveLength(1);
  });

  it("throws OptimisticLockError on stale expectedVersion update", () => {
    const { service } = createTestService();
    const { record } = service.createTimeline("tenant-a", "user-1", {
      name: "Draft",
      repoRoot: "/repo/draft",
    });

    service.updateTimeline("tenant-a", "user-1", record.id, {
      name: "Draft v2",
      expectedVersion: 1,
    });

    expect(() =>
      service.updateTimeline("tenant-a", "user-1", record.id, {
        name: "Stale write",
        expectedVersion: 1,
      }),
    ).toThrow(OptimisticLockError);
  });

  it("creates shadow-ref checkpoints with real deflate delta packing and SHA-256 tree digest", () => {
    const { service } = createTestService();
    const { record: tl } = service.createTimeline("tenant-a", "user-1", {
      name: "Site",
      repoRoot: "/repo/site",
    });

    const repetitiveContent = "<section>Hero banner content</section>\n".repeat(
      40,
    );
    const created = service.createCheckpoint(
      "tenant-a",
      "user-1",
      {
        timelineId: tl.id,
        label: "Add hero section",
        files: [
          { path: "src/Hero.tsx", content: repetitiveContent },
          {
            path: "src/index.css",
            content: "body { margin: 0; }\n".repeat(20),
          },
        ],
      },
      "idem-cp-1",
    );

    expect(created.replayed).toBe(false);
    expect(created.snapshot.shadowRef).toBe(
      `refs/wb-checkpoints/${tl.id}/snap-1`,
    );
    expect(created.snapshot.fileCount).toBe(2);
    expect(created.snapshot.rawBytes).toBeGreaterThan(0);
    expect(created.snapshot.deltaBytes).toBeLessThanOrEqual(
      created.snapshot.rawBytes,
    );
    expect(created.compressionRatio).toBeLessThan(1);
    expect(created.snapshot.treeSha256).toMatch(/^[a-f0-9]{64}$/);

    const replayed = service.createCheckpoint(
      "tenant-a",
      "user-1",
      {
        timelineId: tl.id,
        label: "Add hero section",
        files: [{ path: "src/Hero.tsx", content: repetitiveContent }],
      },
      "idem-cp-1",
    );
    expect(replayed.replayed).toBe(true);
    expect(replayed.snapshot.id).toBe(created.snapshot.id);
  });

  it("chains parent snapshot IDs sequentially across checkpoints", () => {
    const { service } = createTestService();
    const { record: tl } = service.createTimeline("tenant-a", "user-1", {
      name: "Chained",
      repoRoot: "/repo/chain",
    });

    const cp1 = service.createCheckpoint("tenant-a", "user-1", {
      timelineId: tl.id,
      label: "First",
      files: [{ path: "a.txt", content: "v1" }],
    });
    const cp2 = service.createCheckpoint("tenant-a", "user-1", {
      timelineId: tl.id,
      label: "Second",
      files: [{ path: "a.txt", content: "v2" }],
    });
    const cp3 = service.createCheckpoint("tenant-a", "user-1", {
      timelineId: tl.id,
      label: "Branch from first",
      parentSnapshotId: cp1.snapshot.id,
      files: [{ path: "a.txt", content: "v1-branch" }],
    });

    expect(cp1.snapshot.parentSnapshotId).toBeNull();
    expect(cp2.snapshot.parentSnapshotId).toBe(cp1.snapshot.id);
    expect(cp3.snapshot.parentSnapshotId).toBe(cp1.snapshot.id);
    expect(service.listCheckpoints("tenant-a", tl.id)).toHaveLength(3);
  });

  it("restores a checkpoint within the 80ms time-travel SLO", () => {
    const { service } = createTestService();
    const { record: tl } = service.createTimeline("tenant-a", "user-1", {
      name: "Time Travel",
      repoRoot: "/repo/tt",
      restoreSloMs: 80,
    });

    const cp1 = service.createCheckpoint("tenant-a", "user-1", {
      timelineId: tl.id,
      label: "Before refactor",
      files: [{ path: "app.ts", content: "export const ok = true;" }],
    });

    const restored = service.restoreCheckpoint("tenant-a", "user-1", {
      timelineId: tl.id,
      snapshotId: cp1.snapshot.id,
    });

    expect(restored.timelineId).toBe(tl.id);
    expect(restored.restoredSnapshotId).toBe(cp1.snapshot.id);
    expect(restored.shadowRef).toBe(cp1.snapshot.shadowRef);
    expect(restored.treeSha256).toBe(cp1.snapshot.treeSha256);
    expect(restored.restoreLatencyMs).toBeGreaterThanOrEqual(0);
    expect(restored.restoreLatencyMs).toBeLessThanOrEqual(80);
    expect(restored.sloMet).toBe(true);
  });

  it("throws TimelineNotFoundError and SnapshotNotFoundError for missing resources", () => {
    const { service } = createTestService();
    const { record: tl } = service.createTimeline("tenant-a", "user-1", {
      name: "Existing",
      repoRoot: "/repo/ex",
    });

    expect(() =>
      service.updateTimeline("tenant-a", "user-1", "tl_missing", {
        name: "Nope",
        expectedVersion: 1,
      }),
    ).toThrow(TimelineNotFoundError);

    expect(() =>
      service.softDeleteTimeline("tenant-a", "user-1", "tl_missing"),
    ).toThrow(TimelineNotFoundError);

    expect(() =>
      service.createCheckpoint("tenant-a", "user-1", {
        timelineId: "tl_missing",
        label: "Bad timeline",
        files: [{ path: "index.ts", content: "x" }],
      }),
    ).toThrow(TimelineNotFoundError);

    expect(() =>
      service.createCheckpoint("tenant-a", "user-1", {
        timelineId: tl.id,
        label: "Bad parent",
        parentSnapshotId: "snap_missing",
        files: [{ path: "index.ts", content: "x" }],
      }),
    ).toThrow(SnapshotNotFoundError);

    expect(() =>
      service.restoreCheckpoint("tenant-a", "user-1", {
        timelineId: tl.id,
        snapshotId: "snap_missing",
      }),
    ).toThrow(SnapshotNotFoundError);
  });
});
