import { admin } from "../feature_http";
import { z } from "zod";
import { websiteBuilderCoreF08StateF08 as table } from "../../../db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  type ProdDb,
} from "../db_repositories";
import { featureHttp } from "../feature_http";
import type { FeatureModule } from "../module_registry";
import { ReusableComponentStarterRegistryService } from "../../../../core/reusable/reusable_component_starter_registry_service";
import {
  ReusableRegistryCreateSchema,
  ReusableRegistryPatchSchema,
} from "../../../../core/reusable/reusable_component_starter_registry_schema";
import {
  DefaultReusableRegistryAdapter,
  isSandboxPolicyViolationError,
} from "../../../../core/reusable/reusable_component_starter_registry_adapter";
import { HttpError } from "../module_registry";
import { sha256Checksum } from "../runtime_primitives";

// This endpoint stores the component and its digest. It never executes submitted JavaScript.
export function createF08Module(
  db: ProdDb,
  config: { url?: string; token?: string } = {
    url: process.env.COMPONENT_ISOLATE_URL,
    token: process.env.COMPONENT_ISOLATE_TOKEN,
  },
  send: (url: string, init: RequestInit) => Promise<Response> = fetch,
): FeatureModule {
  const service = new ReusableComponentStarterRegistryService(
    new DrizzleFeatureStateRepository(db, table),
    new DrizzleUsageLedgerRepository(db),
  );
  const mounted = featureHttp({
    db,
    table,
    prefix: "/api/v2/website_builder/reusable-component-starter-registry",
    createSchema: ReusableRegistryCreateSchema.omit({
      simulateDegraded: true,
    }).strict(),
    patchSchema: ReusableRegistryPatchSchema.pick({
      expectedVersion: true,
      cpuQuotaMs: true,
      memoryQuotaMb: true,
    }).strict(),
    create: (args) => {
      try {
        return service.create(args);
      } catch (err) {
        if (isSandboxPolicyViolationError(err))
          throw new HttpError(
            400,
            "INVALID_BUNDLE",
            "Component violates the bundle policy",
          );
        throw err;
      }
    },
    update: (args) => {
      const existing = new DrizzleFeatureStateRepository(db, table).findById(
        args.tenantId,
        args.id,
      );
      if (existing && JSON.parse(existing.payloadJson).installation)
        throw new HttpError(
          409,
          "INSTALLED",
          "Uninstall before changing the manifest",
        );
      return service.update(args);
    },
    remove: (args) => service.softDelete(args),
    view(row) {
      const payload = JSON.parse(row.payloadJson);
      if (
        !payload.degradedFallback &&
        sha256Checksum(payload.bundleSource) !== payload.bundleIntegrityDigest
      )
        throw new HttpError(
          409,
          "BUNDLE_INTEGRITY",
          "Stored component failed integrity verification",
        );
      return {
        id: row.id,
        version: row.version,
        status: payload.installation ? "installed" : row.status,
        payload,
      };
    },
  });
  return {
    ...mounted,
    async handle(request) {
      const route = /^\/([\w-]{1,128})\/(install|uninstall|render)$/.exec(
        request.path,
      );
      if (!route || request.method !== "POST") return mounted.handle(request);
      admin(request.principal);
      if (request.url.search)
        throw new HttpError(400, "INVALID_QUERY", "No query expected");
      const { expectedVersion } = z
        .object({ expectedVersion: z.number().int().positive() })
        .strict()
        .parse(request.body);
      const { tenantId, actorId } = request.principal,
        id = route[1];
      const repo = new DrizzleFeatureStateRepository(db, table);
      const conflict = () =>
        new HttpError(409, "STALE", "Refresh the current record");
      const read = () => {
        const row = repo.findById(tenantId, id);
        if (!row || row.version !== expectedVersion) throw conflict();
        return row;
      };
      const row = read(),
        p = JSON.parse(row.payloadJson);
      if (
        row.status !== "published" ||
        !p.sandboxValidated ||
        p.degradedFallback ||
        typeof p.bundleSource !== "string" ||
        sha256Checksum(p.bundleSource) !== p.bundleIntegrityDigest
      )
        throw conflict();
      const manifest = ReusableRegistryCreateSchema.parse(p);
      const compiled = new DefaultReusableRegistryAdapter().validateAndCompile(
        manifest,
      );
      if (
        compiled.manifestChecksum !== p.manifestChecksum ||
        compiled.abiLensChecksum !== p.abiLensChecksum
      )
        throw conflict();
      const action = route[2];
      if (action !== "render") {
        if ((action === "install") === Boolean(p.installation))
          throw conflict();
        const installation =
          action === "install"
            ? {
                actorId,
                manifestChecksum: compiled.manifestChecksum,
                capabilities: compiled.capabilities,
              }
            : null;
        return db.transaction(() => {
          const updated = repo.updateWithOptimisticLock({
            tenantId,
            id,
            expectedVersion,
            payload: { ...p, installation },
          });
          if (!updated) throw conflict();
          new DrizzleUsageLedgerRepository(db).record({
            tenantId,
            actorId,
            featureId: "R36-F08",
            operation: action,
            units: 1,
            latencyMs: 0,
            statusCode: 200,
          });
          return {
            status: 200,
            body: { installation, version: updated.version },
          };
        });
      }
      if (
        p.installation?.manifestChecksum !== compiled.manifestChecksum ||
        JSON.stringify(p.installation.capabilities) !==
          JSON.stringify(compiled.capabilities)
      )
        throw conflict();
      const { url, token } = config;
      if (
        !url ||
        !URL.canParse(url) ||
        new URL(url).protocol !== "https:" ||
        new URL(url).username ||
        new URL(url).password ||
        !token?.trim()
      )
        throw new HttpError(503, "UNCONFIGURED", "Provider is unavailable");
      const payload = {
        tenantId,
        actorId,
        packageId: id,
        version: expectedVersion,
        digest: p.bundleIntegrityDigest,
        source: manifest.bundleSource,
        abi: manifest.abiVersion,
        capabilities: manifest.capabilities,
        cpuQuotaMs: manifest.cpuQuotaMs,
        memoryQuotaMb: manifest.memoryQuotaMb,
        network: false,
        props: {},
      };
      try {
        const response = await send(url, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(10000),
          headers: {
            "content-type": "application/json",
            authorization: "Bearer " + token,
            "idempotency-key": tenantId + "-" + id + "-" + expectedVersion,
          },
          body: JSON.stringify(payload),
        });
        if (!response.ok || !response.body) throw new Error();
        const parts: Uint8Array[] = [];
        let size = 0;
        const reader = response.body.getReader();
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          size += chunk.value.length;
          if (size > 65536) {
            await reader.cancel();
            throw new Error();
          }
          parts.push(chunk.value);
        }
        const raw = Buffer.concat(parts).toString("utf8");
        const receipt = z
          .object({
            tenantId: z.literal(tenantId),
            packageId: z.literal(id),
            version: z.literal(expectedVersion),
            digest: z.literal(String(p.bundleIntegrityDigest)),
            text: z.string().max(8192),
            cpuMs: z.number().nonnegative().max(manifest.cpuQuotaMs),
            memoryMb: z.number().nonnegative().max(manifest.memoryQuotaMb),
          })
          .strict()
          .parse(JSON.parse(raw));
        read();
        new DrizzleUsageLedgerRepository(db).record({
          tenantId,
          actorId,
          featureId: "R36-F08",
          operation: "isolated_render",
          units: 1,
          latencyMs: Math.ceil(receipt.cpuMs),
          statusCode: 200,
        });
        return { status: 200, body: { receipt } };
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(
          502,
          "INVALID_RECEIPT",
          "Provider returned no valid receipt",
        );
      }
    },
  };
}
