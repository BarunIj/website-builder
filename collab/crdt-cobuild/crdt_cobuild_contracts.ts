import { z } from "zod";
import type {
  CrdtOpRow,
  FeatureRecord,
} from "../../src/server/prod/db_repositories";

export const CRDT_FEATURE_ID = "R36-F63" as const;

export const CrdtActorRoleSchema = z.enum(["viewer", "editor", "admin"]);
export type CrdtActorRole = z.infer<typeof CrdtActorRoleSchema>;

export const CrdtTurnLockStateSchema = z.enum(["idle", "locked", "committing"]);
export type CrdtTurnLockState = z.infer<typeof CrdtTurnLockStateSchema>;

export const CrdtOpTypeSchema = z.enum([
  "edit",
  "prompt_enqueue",
  "acquire_lock",
  "commit_lock",
  "release_lock",
]);
export type CrdtOpType = z.infer<typeof CrdtOpTypeSchema>;

export const CreateCrdtSessionSchema = z.object({
  name: z.string().trim().min(1).max(160),
  workspaceId: z.string().trim().min(1).max(128),
  idempotencyKey: z.string().trim().min(1).max(200).optional(),
  documentPath: z.string().trim().min(1).max(256).default("src/App.tsx"),
  initialContent: z.string().max(100_000).default(""),
  previewBaseUrl: z.string().trim().url().default("https://preview.local"),
  actorRole: CrdtActorRoleSchema.default("editor"),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type CreateCrdtSessionInput = z.input<typeof CreateCrdtSessionSchema>;

export const UpdateCrdtSessionSchema = z.object({
  expectedVersion: z.number().int().min(1),
  name: z.string().trim().min(1).max(160).optional(),
  documentPath: z.string().trim().min(1).max(256).optional(),
  previewBaseUrl: z.string().trim().url().optional(),
  status: z.enum(["active", "paused", "archived"]).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type UpdateCrdtSessionInput = z.input<typeof UpdateCrdtSessionSchema>;

export const ApplyCrdtOpSchema = z.object({
  opType: CrdtOpTypeSchema,
  documentPath: z.string().trim().min(1).max(256),
  patchContent: z.string().max(100_000).default(""),
  clientClock: z.number().int().min(0),
  actorRole: CrdtActorRoleSchema.default("editor"),
  simulateSyncFailure: z.boolean().default(false),
});
export type ApplyCrdtOpInput = z.input<typeof ApplyCrdtOpSchema>;

export interface CrdtSessionPayload {
  name: string;
  workspaceId: string;
  documentPath: string;
  content: string;
  previewBaseUrl: string;
  previewUrl: string;
  lamportClock: number;
  turnLockState: CrdtTurnLockState;
  lockHolderId: string | null;
  lastStateSha256: string;
  opCount: number;
  queuedPrompts: string[];
  metadata: Record<string, unknown>;
}

export interface CrdtOpResult {
  session: FeatureRecord<CrdtSessionPayload>;
  op: CrdtOpRow;
  turnLockState: CrdtTurnLockState;
  clockTick: number;
  previewUrl: string;
  stateSha256: string;
  degraded: boolean;
  latencyMs: number;
}

export class CrdtAccessDeniedError extends Error {
  readonly code = "CRDT_ACCESS_DENIED" as const;
  readonly statusCode = 403;

  constructor(actorId: string, role: string, opType: string) {
    super(
      `Actor '${actorId}' with role '${role}' is not permitted to perform '${opType}'.`,
    );
    this.name = "CrdtAccessDeniedError";
  }
}

export class CrdtTurnLockConflictError extends Error {
  readonly code = "CRDT_TURN_LOCK_CONFLICT" as const;
  readonly statusCode = 409;

  constructor(
    public readonly sessionId: string,
    public readonly turnLockState: CrdtTurnLockState,
    public readonly lockHolderId: string | null,
    public readonly attemptedBy: string,
    message?: string,
  ) {
    super(
      message ??
        `Turn lock conflict on session '${sessionId}': state='${turnLockState}', holder='${lockHolderId ?? "none"}', actor='${attemptedBy}'.`,
    );
    this.name = "CrdtTurnLockConflictError";
  }
}

export class CrdtNotFoundError extends Error {
  readonly code = "CRDT_SESSION_NOT_FOUND" as const;
  readonly statusCode = 404;

  constructor(sessionId: string) {
    super(`CRDT co-build session '${sessionId}' not found.`);
    this.name = "CrdtNotFoundError";
  }
}

export class CrdtCrossTenantError extends Error {
  readonly code = "CROSS_TENANT_FORBIDDEN" as const;
  readonly statusCode = 403;

  constructor(sessionId: string) {
    super(`Cross-tenant access denied for CRDT session '${sessionId}'.`);
    this.name = "CrdtCrossTenantError";
  }
}
