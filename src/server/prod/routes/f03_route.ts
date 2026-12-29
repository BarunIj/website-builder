import { z } from "zod";
import { websiteBuilderCoreF03StateF03 as table } from "../../../db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  type ProdDb,
} from "../db_repositories";
import { featureHttp } from "../feature_http";
import { HttpError, type FeatureModule } from "../module_registry";
import { sha256Checksum } from "../runtime_primitives";
import { AstTaggedVisualClickToEditModeService } from "../../../../core/ast-tagged/ast_tagged_visual_click_to_edit_mode_service";
import {
  AstClickToEditCreateSchema,
  AstClickToEditOperationSchema,
} from "../../../../core/ast-tagged/ast_tagged_visual_click_to_edit_mode_schema";
import {
  edit,
  prepareSourceParser,
  SelectionError,
  type Revision,
} from "../../../../core/ast-tagged/source_adapter";

const operations = z
  .array(
    AstClickToEditOperationSchema.extend({
      nextValue: z.string().max(512),
    }).strict(),
  )
  .min(1)
  .max(12);
const create = AstClickToEditCreateSchema.omit({ simulateDegraded: true })
  .extend({
    source: z.string().min(1).max(65536),
    filePath: z
      .string()
      .max(256)
      .regex(/^(?:[\w-]+\/)*[\w-]+\.[jt]sx$/),
    operations,
  })
  .strict();
const patch = z
  .object({
    expectedVersion: z.number().int().positive(),
    undo: z.literal(true).optional(),
    operations: operations.optional(),
    vectorClock: z
      .record(z.string(), z.number().int().nonnegative())
      .optional(),
    digest: z.string().optional(),
  })
  .strict()
  .refine((x) => !(x.undo && x.operations));
function change(...args: Parameters<typeof edit>) {
  try {
    return edit(...args);
  } catch (error) {
    if (error instanceof SelectionError)
      throw new HttpError(409, "STALE_NODE", "Select the current component");
    throw new HttpError(
      400,
      "INVALID_SOURCE",
      "Invalid syntax or unsupported attribute",
    );
  }
}
export function createF03Module(db: ProdDb): FeatureModule {
  const state = new DrizzleFeatureStateRepository(db, table);
  const service = new AstTaggedVisualClickToEditModeService(
    state,
    new DrizzleUsageLedgerRepository(db),
  );
  const mod = featureHttp({
    db,
    table,
    createSchema: create,
    patchSchema: patch,
    prefix: "/api/v2/website_builder/ast-tagged-visual-click-to-edit-mode",
    create(args) {
      if (Object.keys(args.input.vectorClock).length)
        throw new HttpError(
          409,
          "CLOCK",
          "New documents start at an empty clock",
        );
      service.create({
        ...args,
        document: change(
          args.input.source,
          args.input.astNodeId,
          args.input.operations,
        ),
      });
    },
    update(args) {
      const { input, tenantId, id } = args;
      const payload = JSON.parse(state.findById(tenantId, id)!.payloadJson);
      const doc = payload.document as Revision;
      if (
        (input.undo || input.operations) &&
        (sha256Checksum(input.vectorClock ?? {}) !==
          sha256Checksum(payload.vectorClock) ||
          input.digest !== doc.digest)
      )
        throw new HttpError(
          409,
          "CONCURRENT_CHANGE",
          "Reload the current source",
        );
      const document = input.undo
        ? change(doc.before, payload.astNodeId, [])
        : input.operations
          ? change(doc.source, payload.astNodeId, input.operations)
          : doc;
      service.update({
        ...args,
        document,
        input: {
          expectedVersion: input.expectedVersion,
          operations: input.operations,
        },
        undo: input.undo,
      });
    },
    remove: (args) => service.softDelete(args),
    action(req) {
      if (req.method === "GET" && req.path === "/events") {
        const records = state.listByTenant(req.principal.tenantId);
        return {
          status: 200,
          stream: true,
          body: records
            .map(
              (r) =>
                "event: source\ndata: " +
                JSON.stringify({
                  id: r.id,
                  version: r.version,
                  checksum: r.auditChecksum,
                }) +
                "\n\n",
            )
            .join(""),
        };
      }
    },
  });
  return {
    ...mod,
    async handle(request) {
      if (request.method === "POST" || request.method === "PATCH")
        await prepareSourceParser();
      return mod.handle(request);
    },
    revision(tenant, id) {
      const row = state.findById(tenant, id);
      return row ? { version: row.version, checksum: row.auditChecksum } : null;
    },
  };
}
