import { z } from "zod";

export const F22_FEATURE_ID = "R36-F22" as const;
export const F22_OWNER_ID = "OWN-06" as const;
export const F22_CONTRACT = "contracts.collab.yjs.ws.v1" as const;
export const F22_CLOUD_EVENT_TYPE =
  "com.atelier.r36.r11_crdt_multiplayer_co_editing_presence.v1" as const;

export const CrdtSnapshotCreateSchema = z.object({
  docId: z.string().min(1).max(160),
  roomName: z.string().min(1).max(160),
  initialState: z.record(z.string(), z.unknown()).default({}),
  maxEditors: z.number().int().min(1).max(500).default(25),
  presenceTtlMs: z.number().int().min(1000).max(300_000).default(30_000),
});

export type CrdtSnapshotCreateInput = z.infer<typeof CrdtSnapshotCreateSchema>;

export const CrdtSnapshotPatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["active", "paused", "archived"]).optional(),
  roomName: z.string().min(1).max(160).optional(),
  maxEditors: z.number().int().min(1).max(500).optional(),
});

export type CrdtSnapshotPatchInput = z.infer<typeof CrdtSnapshotPatchSchema>;

export const CrdtDeltaApplySchema = z.object({
  docId: z.string().min(1).max(160),
  clientId: z.string().min(1).max(128),
  lamportClock: z.number().int().min(1),
  entries: z.record(z.string(), z.unknown()),
});

export type CrdtDeltaApplyInput = z.infer<typeof CrdtDeltaApplySchema>;

export const PresenceSelectionSchema = z.object({
  startLine: z.number().int().min(0),
  startCol: z.number().int().min(0),
  endLine: z.number().int().min(0),
  endCol: z.number().int().min(0),
});

export type PresenceSelection = z.infer<typeof PresenceSelectionSchema>;

export const PresenceHeartbeatSchema = z.object({
  docId: z.string().min(1).max(160),
  clientId: z.string().min(1).max(128),
  actorName: z.string().min(1).max(120),
  cursorLine: z.number().int().min(0),
  cursorCol: z.number().int().min(0),
  selection: PresenceSelectionSchema.optional(),
});

export type PresenceHeartbeatInput = z.infer<typeof PresenceHeartbeatSchema>;
