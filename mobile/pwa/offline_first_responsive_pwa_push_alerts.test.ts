import { describe, expect, it, beforeEach } from "vitest";
import {
  createProdSqliteDb,
  OptimisticLockError,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import {
  buildSignedPushPayload,
  buildWebAppManifest,
  computeOfflineMutationChecksum,
  scoreLighthousePwaReadiness,
  verifySignedPushPayload,
} from "./offline_first_responsive_pwa_push_alerts_adapter";
import {
  F34_CLOUD_EVENT_TYPE,
  F34_CONTRACT,
  F34_FEATURE_ID,
} from "./offline_first_responsive_pwa_push_alerts_schema";
import { OfflineFirstResponsivePwaPushAlertsService } from "./offline_first_responsive_pwa_push_alerts_service";

describe("R36-F34 Offline-First Responsive PWA & Push Alerts", () => {
  let db: ProdDb;
  let service: OfflineFirstResponsivePwaPushAlertsService;

  beforeEach(() => {
    db = createProdSqliteDb(":memory:");
    service = new OfflineFirstResponsivePwaPushAlertsService({ db });
  });

  it("exports canonical feature constants", () => {
    expect(F34_FEATURE_ID).toBe("R36-F34");
    expect(F34_CONTRACT).toBe("internal.core.v1");
    expect(F34_CLOUD_EVENT_TYPE).toBe(
      "com.atelier.r36.offline_first_responsive_pwa_push_alerts.v1",
    );
  });

  it("performs cursor CRUD with idempotency and optimistic lock conflict", () => {
    const first = service.createCursor("tenant-a", "actor-1", "idem-1", {
      deviceId: "ios-safari-01",
      appName: "Atelier Studio",
      startUrl: "/studio",
      themeColor: "#0f172a",
      cacheStrategy: "stale-while-revalidate",
    });

    expect(first.deduplicated).toBe(false);
    expect(first.row.status).toBe("active");
    expect(first.row.version).toBe(1);
    expect(first.event.type).toBe(F34_CLOUD_EVENT_TYPE);

    const dup = service.createCursor("tenant-a", "actor-1", "idem-1", {
      deviceId: "ios-safari-01",
      appName: "Atelier Studio",
    });
    expect(dup.deduplicated).toBe(true);
    expect(dup.row.id).toBe(first.row.id);

    const fetched = service.getCursor("tenant-a", first.row.id);
    expect(fetched?.id).toBe(first.row.id);
    expect(service.listCursors("tenant-a")).toHaveLength(1);

    const updated = service.updateCursor("tenant-a", "actor-1", first.row.id, {
      expectedVersion: 1,
      status: "paused",
      cacheStrategy: "cache-first",
    });
    expect(updated.row.version).toBe(2);
    expect(updated.row.status).toBe("paused");

    expect(() =>
      service.updateCursor("tenant-a", "actor-1", first.row.id, {
        expectedVersion: 1,
        status: "archived",
      }),
    ).toThrowError(OptimisticLockError);

    const deleted = service.softDeleteCursor(
      "tenant-a",
      "actor-1",
      first.row.id,
    );
    expect(deleted.deleted).toBe(true);
    expect(service.getCursor("tenant-a", first.row.id)).toBeNull();
    expect(service.listCursors("tenant-a")).toHaveLength(0);
  });

  it("builds a complete Web App Manifest and scores Lighthouse PWA readiness >= 95", () => {
    const manifest = buildWebAppManifest({
      appName: "Atelier Mobile",
      startUrl: "/",
      themeColor: "#0f172a",
      cacheStrategy: "network-first",
    });

    expect(manifest.name).toBe("Atelier Mobile");
    expect(manifest.display).toBe("standalone");
    expect(manifest.start_url).toBe("/");
    expect(manifest.icons.length).toBeGreaterThanOrEqual(2);

    const completeAudit = scoreLighthousePwaReadiness({
      manifest,
      serviceWorkerScope: manifest.scope,
      cacheStrategy: manifest.cache_strategy,
    });
    expect(completeAudit.score).toBeGreaterThanOrEqual(95);
    expect(completeAudit.installable).toBe(true);
    expect(completeAudit.checks.every((c) => c.passed)).toBe(true);

    const incompleteAudit = scoreLighthousePwaReadiness({
      manifest: { name: "Incomplete" },
      serviceWorkerScope: null,
      cacheStrategy: null,
    });
    expect(incompleteAudit.score).toBeLessThan(95);
    expect(incompleteAudit.installable).toBe(false);
  });

  it("enqueues offline mutations with deterministic SHA-256 checksums and syncs them in clientSeq order", () => {
    const { row: cursor } = service.createCursor(
      "tenant-a",
      "actor-1",
      "idem-sync",
      {
        deviceId: "android-chrome-01",
        appName: "Atelier Offline",
      },
    );

    const m2 = service.enqueueMutation("tenant-a", "actor-1", {
      cursorId: cursor.id,
      clientSeq: 2,
      operation: "update",
      entityPath: "/pages/home",
      payload: { title: "Updated" },
    });
    const m1 = service.enqueueMutation("tenant-a", "actor-1", {
      cursorId: cursor.id,
      clientSeq: 1,
      operation: "create",
      entityPath: "/pages/home",
      payload: { title: "Initial" },
    });

    const expectedChecksum = computeOfflineMutationChecksum({
      cursorId: cursor.id,
      clientSeq: 1,
      operation: "create",
      entityPath: "/pages/home",
      payload: { title: "Initial" },
    });
    expect(m1.mutation.checksumSha256).toBe(expectedChecksum);
    expect(m1.mutation.syncStatus).toBe("pending");
    expect(m2.mutation.syncStatus).toBe("pending");

    const listedBefore = service.listMutations("tenant-a", cursor.id);
    expect(listedBefore.map((m) => m.clientSeq)).toEqual([1, 2]);

    const syncResult = service.syncPendingMutations("tenant-a", cursor.id);
    expect(syncResult.cursorId).toBe(cursor.id);
    expect(syncResult.syncedCount).toBe(2);
    expect(syncResult.totalCount).toBe(2);
    expect(syncResult.mutations.map((m) => m.clientSeq)).toEqual([1, 2]);
    expect(syncResult.mutations.every((m) => m.syncStatus === "synced")).toBe(
      true,
    );

    const resync = service.syncPendingMutations("tenant-a", cursor.id);
    expect(resync.syncedCount).toBe(0);
    expect(resync.totalCount).toBe(2);
  });

  it("signs push notification payloads with HMAC-SHA256 and detects tampering", () => {
    const secret = "push-webhook-secret-xyz";
    const signed = buildSignedPushPayload({
      tenantId: "tenant-a",
      cursorId: "cursor-123",
      title: "Site Published",
      body: "Your latest edits are now live.",
      url: "/deployments/latest",
      tag: "deploy",
      data: { deploymentId: "dep_42" },
      secret,
      timestampMs: 1_760_000_000_000,
    });

    expect(signed.signatureAlg).toBe("hmac-sha256");
    expect(signed.signatureHex).toMatch(/^[0-9a-f]{64}$/);
    expect(verifySignedPushPayload(signed, secret)).toBe(true);
    expect(verifySignedPushPayload(signed, "wrong-secret")).toBe(false);
    expect(
      verifySignedPushPayload(
        {
          payload: { ...signed.payload, title: "Tampered" },
          signatureHex: signed.signatureHex,
        },
        secret,
      ),
    ).toBe(false);
  });

  it("enforces cross-tenant isolation across cursors and offline mutations", () => {
    const { row: cursorA } = service.createCursor(
      "tenant-a",
      "actor-a",
      "idem-a",
      {
        deviceId: "device-a",
        appName: "Tenant A App",
      },
    );
    service.enqueueMutation("tenant-a", "actor-a", {
      cursorId: cursorA.id,
      clientSeq: 1,
      operation: "create",
      entityPath: "/blocks/hero",
      payload: { heading: "Hello A" },
    });

    expect(service.getCursor("tenant-b", cursorA.id)).toBeNull();
    expect(service.listCursors("tenant-b")).toHaveLength(0);
    expect(service.listMutations("tenant-b", cursorA.id)).toHaveLength(0);
    expect(
      service.softDeleteCursor("tenant-b", "actor-b", cursorA.id).deleted,
    ).toBe(false);
    expect(() =>
      service.updateCursor("tenant-b", "actor-b", cursorA.id, {
        expectedVersion: 1,
        status: "archived",
      }),
    ).toThrow();
    expect(() =>
      service.enqueueMutation("tenant-b", "actor-b", {
        cursorId: cursorA.id,
        clientSeq: 2,
        operation: "update",
        entityPath: "/blocks/hero",
        payload: { heading: "Hijack" },
      }),
    ).toThrow();
    expect(() =>
      service.syncPendingMutations("tenant-b", cursorA.id),
    ).toThrow();

    expect(service.getCursor("tenant-a", cursorA.id)?.id).toBe(cursorA.id);
    expect(service.listMutations("tenant-a", cursorA.id)).toHaveLength(1);
  });
});
