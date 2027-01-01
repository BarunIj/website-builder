import { afterEach, beforeEach, expect, it } from "vitest";
import { websiteBuilderCoreF02StateF02 } from "../../src/db/prod_schema";
import {
  createProdSqliteDb,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import { R38MultiModelCodingRouterDiffsService } from "./r38_multi_model_coding_router_diffs_service";

let db: ProdDb;
let router: R38MultiModelCodingRouterDiffsService;
const request = {
  tenantId: "first",
  actorId: "author",
  idempotencyKey: "diff-1",
  input: {
    targetModel: "gpt-5-codex" as const,
    prompt: "Rename the export",
    maxConcurrency: 1,
    files: [
      {
        path: "app.ts",
        originalContent: "export const a=1",
        patchedContent: "export const b=1",
      },
      {
        path: "index.ts",
        originalContent: "unchanged",
        patchedContent: "unchanged",
      },
    ],
  },
};
beforeEach(() => {
  db = createProdSqliteDb(":memory:");
  router = new R38MultiModelCodingRouterDiffsService(
    new DrizzleFeatureStateRepository(db, websiteBuilderCoreF02StateF02),
    new DrizzleUsageLedgerRepository(db),
  );
});
afterEach(() => db.$client.close());

it("persists the computed change and splits work at the configured batch limit", () => {
  const { row } = router.create(request);
  expect(row.status).toBe("routed");
  const payload = JSON.parse(row.payloadJson);
  expect(payload).toMatchObject({
    targetModel: request.input.targetModel,
    batchesProcessed: 2,
    totalAddedLines: 1,
    totalRemovedLines: 1,
    backpressureClamped: true,
  });
  expect(payload.unifiedDiff).toContain("-export const a=1\n+export const b=1");
});
it("deduplicates scoped retries without exposing another tenant's record", () => {
  const { row } = router.create(request);
  expect(router.create(request)).toMatchObject({
    deduplicated: true,
    row: { id: row.id },
  });
  expect(router.getById("second", row.id)).toBeNull();
  expect(router.create({ ...request, tenantId: "second" }).row.id).not.toBe(
    row.id,
  );
  expect(router.list("first")).toHaveLength(1);
});
it("rejects invalid pool sizes before inserting a record", () => {
  expect(() =>
    router.create({
      ...request,
      input: { ...request.input, maxConcurrency: 0 },
    }),
  ).toThrow();
  expect(router.list("first")).toHaveLength(0);
});
