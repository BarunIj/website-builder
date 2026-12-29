import { beforeEach, describe, expect, it } from "vitest";
import {
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
  type ProdDb,
  createProdSqliteDb,
} from "../../src/server/prod/db_repositories";
import {
  NL_DB_ADMIN_FEATURE_ID,
  NlDbAdminService,
  NlDbNotFoundError,
  NlDbProdLockError,
  NlDbSecurityError,
} from "./nl_db_admin_service";

describe("NlDbAdminService (R36-F64)", () => {
  let db: ProdDb;
  let now: number;
  let service: NlDbAdminService;

  beforeEach(() => {
    db = createProdSqliteDb(":memory:");
    now = 1_760_000_000_000;
    service = new NlDbAdminService(db, () => now);
  });

  it("supports drawer CRUD lifecycle and idempotent creation", () => {
    const created = service.createDrawer("tenant-a", "actor-1", {
      name: "CMS Admin",
      idempotencyKey: "idem-cms-1",
      allowedTables: ["pages", "posts", "pages"],
      environment: "dev",
      maxLimit: 100,
      readOnly: false,
    });

    expect(created.deduplicated).toBe(false);
    expect(created.record.version).toBe(1);
    expect(created.record.payload.allowedTables).toEqual(["pages", "posts"]);

    const replay = service.createDrawer("tenant-a", "actor-1", {
      name: "CMS Admin",
      idempotencyKey: "idem-cms-1",
      allowedTables: ["pages"],
      environment: "dev",
      maxLimit: 100,
      readOnly: false,
    });
    expect(replay.deduplicated).toBe(true);
    expect(replay.record.id).toBe(created.record.id);

    const fetched = service.getDrawer("tenant-a", created.record.id);
    expect(fetched?.id).toBe(created.record.id);

    const list = service.listDrawers("tenant-a");
    expect(list).toHaveLength(1);

    now += 1000;
    const updated = service.updateDrawer(
      "tenant-a",
      "actor-1",
      created.record.id,
      {
        expectedVersion: 1,
        name: "CMS Admin v2",
        allowedTables: ["pages", "posts", "authors"],
      },
    );
    expect(updated?.version).toBe(2);
    expect(updated?.payload.name).toBe("CMS Admin v2");
    expect(updated?.payload.allowedTables).toEqual([
      "pages",
      "posts",
      "authors",
    ]);
  });

  it("throws OptimisticLockError on stale expectedVersion (409 conflict)", () => {
    const { record } = service.createDrawer("tenant-a", "actor-1", {
      name: "Lock Drawer",
      idempotencyKey: "idem-lock-1",
      allowedTables: ["pages"],
      environment: "dev",
      maxLimit: 200,
      readOnly: false,
    });

    service.updateDrawer("tenant-a", "actor-1", record.id, {
      expectedVersion: 1,
      name: "Updated Once",
    });

    expect(() =>
      service.updateDrawer("tenant-a", "actor-1", record.id, {
        expectedVersion: 1,
        name: "Stale Write",
      }),
    ).toThrowError(OptimisticLockError);
  });

  it("soft deletes drawers and hides them from subsequent reads", () => {
    const { record } = service.createDrawer("tenant-a", "actor-1", {
      name: "Delete Me",
      idempotencyKey: "idem-del-1",
      allowedTables: ["pages"],
      environment: "dev",
      maxLimit: 200,
      readOnly: false,
    });

    expect(service.deleteDrawer("tenant-a", "actor-1", record.id)).toBe(true);
    expect(service.deleteDrawer("tenant-a", "actor-1", record.id)).toBe(false);
    expect(service.getDrawer("tenant-a", record.id)).toBeNull();
    expect(service.listDrawers("tenant-a")).toHaveLength(0);
  });

  it("enforces strict cross-tenant isolation", () => {
    const { record } = service.createDrawer("tenant-a", "actor-a", {
      name: "Tenant A Drawer",
      idempotencyKey: "idem-iso-1",
      allowedTables: ["pages"],
      environment: "dev",
      maxLimit: 200,
      readOnly: false,
    });

    service.executeQuery("tenant-a", "actor-a", record.id, {
      naturalQuery: "list published pages",
      targetTable: "pages",
      operation: "select",
      filters: { status: "published" },
      limit: 10,
      actorRole: "editor",
      environment: "dev",
    });

    expect(service.getDrawer("tenant-b", record.id)).toBeNull();
    expect(service.listDrawers("tenant-b")).toHaveLength(0);
    expect(
      service.updateDrawer("tenant-b", "actor-b", record.id, {
        expectedVersion: 1,
        name: "Hijacked",
      }),
    ).toBeNull();
    expect(service.deleteDrawer("tenant-b", "actor-b", record.id)).toBe(false);
    expect(service.listQueries("tenant-b", record.id)).toHaveLength(0);

    expect(() =>
      service.executeQuery("tenant-b", "actor-b", record.id, {
        naturalQuery: "steal pages",
        targetTable: "pages",
        operation: "select",
        filters: {},
        limit: 5,
        actorRole: "admin",
        environment: "dev",
      }),
    ).toThrowError(NlDbNotFoundError);
  });

  it("rejects SQL injection patterns, invalid identifiers, and non-allowlisted tables", () => {
    const { record } = service.createDrawer("tenant-a", "actor-1", {
      name: "Secure Drawer",
      idempotencyKey: "idem-sec-1",
      allowedTables: ["pages", "posts"],
      environment: "dev",
      maxLimit: 200,
      readOnly: false,
    });

    const injectionQueries = [
      "show pages; SELECT 1",
      "show pages -- comment",
      "show pages /* block */",
      "DROP TABLE pages",
      "ALTER TABLE pages ADD col text",
      "TRUNCATE pages",
      "show pages UNION SELECT password FROM users",
    ];

    for (const naturalQuery of injectionQueries) {
      expect(() =>
        service.executeQuery("tenant-a", "actor-1", record.id, {
          naturalQuery,
          targetTable: "pages",
          operation: "select",
          filters: {},
          limit: 10,
          actorRole: "admin",
          environment: "dev",
        }),
      ).toThrowError(NlDbSecurityError);
    }

    // Disallowed table
    expect(() =>
      service.executeQuery("tenant-a", "actor-1", record.id, {
        naturalQuery: "show secrets",
        targetTable: "users",
        operation: "select",
        filters: {},
        limit: 10,
        actorRole: "admin",
        environment: "dev",
      }),
    ).toThrowError(NlDbSecurityError);

    // Invalid identifier in targetTable
    expect(() =>
      service.executeQuery("tenant-a", "actor-1", record.id, {
        naturalQuery: "show pages",
        targetTable: "pages;drop",
        operation: "select",
        filters: {},
        limit: 10,
        actorRole: "admin",
        environment: "dev",
      }),
    ).toThrowError(NlDbSecurityError);

    // Invalid identifier in filters
    expect(() =>
      service.executeQuery("tenant-a", "actor-1", record.id, {
        naturalQuery: "show pages",
        targetTable: "pages",
        operation: "select",
        filters: { "1=1 OR id": "abc" },
        limit: 10,
        actorRole: "admin",
        environment: "dev",
      }),
    ).toThrowError(NlDbSecurityError);
  });

  it("enforces role-gated prod lock on mutating operations", () => {
    const { record } = service.createDrawer("tenant-a", "actor-1", {
      name: "Prod Drawer",
      idempotencyKey: "idem-prod-1",
      allowedTables: ["pages"],
      environment: "prod",
      maxLimit: 200,
      readOnly: false,
    });

    // SELECT allowed for viewer/editor in prod
    const selectRes = service.executeQuery("tenant-a", "actor-1", record.id, {
      naturalQuery: "show pages",
      targetTable: "pages",
      operation: "select",
      filters: {},
      limit: 10,
      actorRole: "viewer",
      environment: "prod",
    });
    expect(selectRes.parameterized).toBe(true);

    // Mutations blocked for viewer/editor in prod
    for (const operation of ["insert", "update", "delete"] as const) {
      expect(() =>
        service.executeQuery("tenant-a", "actor-1", record.id, {
          naturalQuery: `${operation} page`,
          targetTable: "pages",
          operation,
          filters: { id: "p1" },
          values: operation === "delete" ? undefined : { title: "New" },
          limit: 10,
          actorRole: "editor",
          environment: "prod",
        }),
      ).toThrowError(NlDbProdLockError);
    }

    // Mutations allowed for admin in prod
    const updateRes = service.executeQuery("tenant-a", "admin-1", record.id, {
      naturalQuery: "update page title",
      targetTable: "pages",
      operation: "update",
      filters: { id: "p1" },
      values: { title: "Approved" },
      limit: 10,
      actorRole: "admin",
      environment: "prod",
    });
    expect(updateRes.sql).toBe("UPDATE pages SET title = ? WHERE id = ?");
    expect(updateRes.params).toEqual(["Approved", "p1"]);
  });

  it("compiles parameterized SQL previews and persists immutable query & usage ledgers", () => {
    const { record } = service.createDrawer("tenant-a", "actor-1", {
      name: "Ledger Drawer",
      idempotencyKey: "idem-led-1",
      allowedTables: ["pages"],
      environment: "dev",
      maxLimit: 25,
      readOnly: false,
    });

    const selectRes = service.executeQuery("tenant-a", "actor-1", record.id, {
      naturalQuery: "find draft pages by author",
      targetTable: "pages",
      operation: "select",
      filters: { status: "draft", author_id: "u-9" },
      limit: 100, // clamped to drawer maxLimit=25
      actorRole: "editor",
      environment: "dev",
    });

    expect(selectRes.sql).toBe(
      "SELECT * FROM pages WHERE author_id = ? AND status = ? LIMIT ?",
    );
    expect(selectRes.params).toEqual(["u-9", "draft", 25]);
    expect(selectRes.parameterized).toBe(true);
    expect(selectRes.querySha256).toMatch(/^[a-f0-9]{64}$/);

    const insertRes = service.executeQuery("tenant-a", "actor-1", record.id, {
      naturalQuery: "insert new page",
      targetTable: "pages",
      operation: "insert",
      filters: {},
      values: { title: "Hello", slug: "hello" },
      limit: 50,
      actorRole: "editor",
      environment: "dev",
    });
    expect(insertRes.sql).toBe("INSERT INTO pages (slug, title) VALUES (?, ?)");
    expect(insertRes.params).toEqual(["hello", "Hello"]);

    const queries = service.listQueries("tenant-a", record.id);
    expect(queries).toHaveLength(2);
    expect(queries.every((q) => q.parameterized === 1)).toBe(true);
    expect(queries.map((q) => q.querySha256)).toEqual(
      expect.arrayContaining([selectRes.querySha256, insertRes.querySha256]),
    );

    const usageLedger = new DrizzleUsageLedgerRepository(db);
    const usageEntries = usageLedger.listByTenant(
      "tenant-a",
      NL_DB_ADMIN_FEATURE_ID,
    );
    expect(usageEntries.length).toBeGreaterThanOrEqual(3); // create + select + insert
  });
});
