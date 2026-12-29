import { describe, expect, it } from "vitest";
import {
  createProdSqliteDb,
  OptimisticLockError,
} from "../../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../../src/server/prod/runtime_primitives";
import {
  buildDesktopIpcUri,
  checkNativePerformanceSla,
  DESKTOP_COLD_LAUNCH_SLA_MS,
  DESKTOP_IDLE_RAM_SLA_MB,
  resolveDeltaConflict,
} from "./standalone_desktop_application_adapter";
import {
  F39_CLOUD_EVENT_TYPE,
  F39_CONTRACT,
  F39_FEATURE_ID,
} from "./standalone_desktop_application_schema";
import { StandaloneDesktopAppService } from "./standalone_desktop_application_service";

function makeService() {
  const db = createProdSqliteDb(":memory:");
  const circuitBreaker = new TenantCircuitBreaker(5, 30_000, 30_000);
  const service = new StandaloneDesktopAppService({ db, circuitBreaker });
  return { db, circuitBreaker, service };
}

describe("R36-F39 Standalone Desktop Application", () => {
  it("supports full CRUD lifecycle for desktop sync state", () => {
    const { service } = makeService();

    const created = service.createSyncState("tenant-1", "actor-1", "idem-1", {
      deviceId: "dev-mac-01",
      osPlatform: "macos",
      airGappedMode: false,
      localSeq: 4,
      keychainBackend: "keychain",
    });

    expect(created.deduplicated).toBe(false);
    expect(created.row.status).toBe("active");
    expect(created.row.version).toBe(1);
    expect(created.event.type).toBe(F39_CLOUD_EVENT_TYPE);
    expect(created.event.subject).toBe(created.row.id);

    const payload = JSON.parse(created.row.payloadJson) as Record<
      string,
      unknown
    >;
    expect(payload.featureId).toBe(F39_FEATURE_ID);
    expect(payload.contract).toBe(F39_CONTRACT);
    expect(payload.deviceId).toBe("dev-mac-01");

    const listed = service.listSyncStates("tenant-1");
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe(created.row.id);

    const fetched = service.getSyncState("tenant-1", created.row.id);
    expect(fetched?.id).toBe(created.row.id);

    const updated = service.updateSyncState(
      "tenant-1",
      "actor-1",
      created.row.id,
      {
        expectedVersion: 1,
        status: "paused",
        localSeq: 9,
        airGappedMode: true,
      },
    );
    expect(updated).not.toBeNull();
    expect(updated?.status).toBe("paused");
    expect(updated?.version).toBe(2);
    const updatedPayload = JSON.parse(updated!.payloadJson) as Record<
      string,
      unknown
    >;
    expect(updatedPayload.localSeq).toBe(9);
    expect(updatedPayload.airGappedMode).toBe(true);

    const deleted = service.softDeleteSyncState(
      "tenant-1",
      "actor-1",
      created.row.id,
    );
    expect(deleted).toBe(true);
    expect(service.getSyncState("tenant-1", created.row.id)).toBeNull();
    expect(service.listSyncStates("tenant-1")).toHaveLength(0);
  });

  it("deduplicates repeated idempotency keys within the same tenant", () => {
    const { service } = makeService();

    const first = service.createSyncState("tenant-1", "actor-1", "idem-dup", {
      deviceId: "dev-win-01",
      osPlatform: "windows",
      keychainBackend: "credential-manager",
    });
    const second = service.createSyncState("tenant-1", "actor-1", "idem-dup", {
      deviceId: "dev-win-01",
      osPlatform: "windows",
      keychainBackend: "credential-manager",
    });

    expect(first.deduplicated).toBe(false);
    expect(second.deduplicated).toBe(true);
    expect(second.row.id).toBe(first.row.id);
  });

  it("throws OptimisticLockError when updating with a stale expectedVersion", () => {
    const { service } = makeService();

    const created = service.createSyncState(
      "tenant-1",
      "actor-1",
      "idem-lock",
      {
        deviceId: "dev-linux-01",
        osPlatform: "linux",
        keychainBackend: "libsecret",
      },
    );

    const updated = service.updateSyncState(
      "tenant-1",
      "actor-1",
      created.row.id,
      { expectedVersion: 1, status: "paused" },
    );
    expect(updated?.version).toBe(2);

    expect(() =>
      service.updateSyncState("tenant-1", "actor-1", created.row.id, {
        expectedVersion: 1,
        status: "archived",
      }),
    ).toThrow(OptimisticLockError);
  });

  it("detects and persists delta conflicts only when localSeq !== remoteSeq", () => {
    const { service } = makeService();

    const created = service.createSyncState(
      "tenant-1",
      "actor-1",
      "idem-sync",
      {
        deviceId: "dev-sync-01",
        osPlatform: "macos",
        localSeq: 5,
        keychainBackend: "keychain",
      },
    );

    const inSync = service.reconcileDelta("tenant-1", "actor-1", {
      syncStateId: created.row.id,
      deviceId: "dev-sync-01",
      entityPath: "/sites/home/index.tsx",
      localSeq: 5,
      remoteSeq: 5,
      strategy: "last-write-wins",
    });
    expect(inSync.conflictRecorded).toBe(false);
    expect(inSync.conflict).toBeNull();
    expect(inSync.resolution).toBe("in-sync");
    expect(inSync.diffSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(inSync.ipcUri).toContain(
      "invoke://local/standalone_desktop_app_dyad_native_local_first_d/reconcile_delta",
    );
    expect(service.listConflicts("tenant-1", "dev-sync-01")).toHaveLength(0);

    const conflicted = service.reconcileDelta("tenant-1", "actor-1", {
      syncStateId: created.row.id,
      deviceId: "dev-sync-01",
      entityPath: "/sites/home/index.tsx",
      localSeq: 7,
      remoteSeq: 12,
      strategy: "last-write-wins",
    });
    expect(conflicted.conflictRecorded).toBe(true);
    expect(conflicted.conflict).not.toBeNull();
    expect(conflicted.resolution).toBe("last-write-wins:remote");
    expect(conflicted.diffSha256).toMatch(/^[a-f0-9]{64}$/);

    const stored = service.listConflicts("tenant-1", "dev-sync-01");
    expect(stored).toHaveLength(1);
    expect(stored[0]?.diffSha256).toBe(conflicted.diffSha256);
    expect(stored[0]?.resolution).toBe("last-write-wins:remote");

    const preferLocal = resolveDeltaConflict({
      deviceId: "dev-sync-01",
      entityPath: "/sites/home/index.tsx",
      localSeq: 7,
      remoteSeq: 12,
      strategy: "prefer-local",
    });
    expect(preferLocal.winner).toBe("local");
    expect(preferLocal.resolution).toBe("prefer-local");

    const preferRemote = resolveDeltaConflict({
      deviceId: "dev-sync-01",
      entityPath: "/sites/home/index.tsx",
      localSeq: 15,
      remoteSeq: 12,
      strategy: "prefer-remote",
    });
    expect(preferRemote.winner).toBe("remote");
    expect(preferRemote.resolution).toBe("prefer-remote");
  });

  it("generates canonical desktop IPC URIs", () => {
    expect(buildDesktopIpcUri("open_project")).toBe(
      "invoke://local/standalone_desktop_app_dyad_native_local_first_d/open_project",
    );
    expect(
      buildDesktopIpcUri("/sync/flush/", { dryRun: true, deviceId: "d-1" }),
    ).toBe(
      "invoke://local/standalone_desktop_app_dyad_native_local_first_d/sync/flush?deviceId=d-1&dryRun=true",
    );
    expect(() => buildDesktopIpcUri("   ")).toThrow(
      "DESKTOP_IPC_ACTION_REQUIRED",
    );
  });

  it("checks native performance SLA budgets strictly", () => {
    const ok = checkNativePerformanceSla({
      coldLaunchMs: DESKTOP_COLD_LAUNCH_SLA_MS - 1,
      idleRamMb: DESKTOP_IDLE_RAM_SLA_MB - 1,
    });
    expect(ok.withinSla).toBe(true);
    expect(ok.violations).toHaveLength(0);

    const breach = checkNativePerformanceSla({
      coldLaunchMs: DESKTOP_COLD_LAUNCH_SLA_MS,
      idleRamMb: DESKTOP_IDLE_RAM_SLA_MB,
    });
    expect(breach.withinSla).toBe(false);
    expect(breach.coldLaunchOk).toBe(false);
    expect(breach.idleRamOk).toBe(false);
    expect(breach.violations).toHaveLength(2);
  });

  it("enforces cross-tenant isolation for sync states and conflicts", () => {
    const { service } = makeService();

    const createdA = service.createSyncState("tenant-a", "actor-a", "idem-a", {
      deviceId: "dev-shared-name",
      osPlatform: "linux",
      keychainBackend: "libsecret",
    });

    service.reconcileDelta("tenant-a", "actor-a", {
      syncStateId: createdA.row.id,
      deviceId: "dev-shared-name",
      entityPath: "/app/layout.tsx",
      localSeq: 2,
      remoteSeq: 5,
      strategy: "last-write-wins",
    });

    expect(service.getSyncState("tenant-b", createdA.row.id)).toBeNull();
    expect(service.listSyncStates("tenant-b")).toHaveLength(0);
    expect(
      service.updateSyncState("tenant-b", "actor-b", createdA.row.id, {
        expectedVersion: 1,
        status: "paused",
      }),
    ).toBeNull();
    expect(
      service.softDeleteSyncState("tenant-b", "actor-b", createdA.row.id),
    ).toBe(false);
    expect(() =>
      service.reconcileDelta("tenant-b", "actor-b", {
        syncStateId: createdA.row.id,
        deviceId: "dev-shared-name",
        entityPath: "/app/layout.tsx",
        localSeq: 1,
        remoteSeq: 2,
      }),
    ).toThrow("SYNC_STATE_NOT_FOUND");
    expect(service.listConflicts("tenant-b", "dev-shared-name")).toHaveLength(
      0,
    );
  });

  it("fails fast when the tenant circuit breaker is open", () => {
    const { service, circuitBreaker } = makeService();
    for (let i = 0; i < 5; i += 1) {
      circuitBreaker.recordFailure("tenant-cb");
    }

    expect(() =>
      service.createSyncState("tenant-cb", "actor-cb", "idem-cb", {
        deviceId: "dev-cb-01",
        osPlatform: "windows",
        keychainBackend: "credential-manager",
      }),
    ).toThrow("CIRCUIT_BREAKER_OPEN");
  });
});
