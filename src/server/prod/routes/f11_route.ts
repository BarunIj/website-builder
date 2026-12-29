import type { OtelSloWindowEvaluation } from "../../../../telemetry/otel/r07_telemetry_error_usage_metering_hook_adapter";
import { websiteBuilderTelemetrySloWindowsF11 as table } from "../../../db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  type ProdDb,
} from "../db_repositories";
import { featureHttp } from "../feature_http";
import { R07TelemetryErrorUsageMeteringService } from "../../../../telemetry/otel/r07_telemetry_error_usage_metering_hook_service";
import {
  OtelTelemetryCreateSchema,
  OtelTelemetryPatchSchema,
  OtelSampleCheckSchema,
} from "../../../../telemetry/otel/r07_telemetry_error_usage_metering_hook_schema";

import { OtlpQueue } from "../../../../telemetry/otel/otlp";
import type { FeatureModule } from "../module_registry";
import type { FeatureStateRow } from "../db_repositories";
export function createF11Module(
  db: ProdDb,
  queue = process.env.WEBSITE_BUILDER_OTLP_URL
    ? new OtlpQueue(process.env.WEBSITE_BUILDER_OTLP_URL)
    : undefined,
): FeatureModule {
  const service = new R07TelemetryErrorUsageMeteringService(
    new DrizzleFeatureStateRepository(db, table),
    new DrizzleUsageLedgerRepository(db),
  );
  const mounted = featureHttp({
    prefix: "/api/v2/website_builder/r07-telemetry-error-usage-metering-hook",
    db,
    table,
    createSchema: OtelTelemetryCreateSchema.omit({
      simulateDegraded: true,
    }).strict(),
    patchSchema: OtelTelemetryPatchSchema.omit({ status: true }).strict(),
    create: (args) => service.create(args),
    update: (args) => service.update(args),
    remove: (args) => service.softDelete(args),
    action({ path, method, body, principal: { tenantId, actorId } }) {
      if (path === "/sample" && method === "POST")
        return {
          status: 200,
          body: service.sampleBatch({
            tenantId,
            actorId,
            input: OtelSampleCheckSchema.strict().parse(body),
          }),
        };
    },
  });

  return {
    ...mounted,
    async handle(request) {
      const result = await mounted.handle(request);
      if (queue && result.status === 201) {
        const record = (
          result.body as {
            record: Pick<FeatureStateRow, "id"> & {
              payload: { evaluation: OtelSloWindowEvaluation };
            };
          }
        ).record;
        queue.add(
          request.principal.tenantId,
          record.id,
          OtelTelemetryCreateSchema.parse(request.body),
          record.payload.evaluation,
        );
      }
      return result;
    },
  };
}
