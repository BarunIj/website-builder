import { z } from "zod";
import type {
  CheckpointSnapshotRow,
  FeatureRecord,
} from "../../src/server/prod/db_repositories";

export const CompressionCodecSchema = z.enum(["zstd-delta", "raw"]);
export type CompressionCodec = z.infer<typeof CompressionCodecSchema>;

export const TimelineStatusSchema = z.enum(["active", "paused", "archived"]);
export type TimelineStatus = z.infer<typeof TimelineStatusSchema>;

export const CheckpointFileEntrySchema = z.object({
  path: z.string().min(1).max(512),
  content: z.string(),
});
export type CheckpointFileEntry = z.infer<typeof CheckpointFileEntrySchema>;

export const CreateTimelineSchema = z.object({
  name: z.string().min(1).max(120),
  repoRoot: z.string().min(1).max(260),
  shadowRefPrefix: z.string().min(1).max(160).default("refs/wb-checkpoints"),
  compressionCodec: CompressionCodecSchema.default("zstd-delta"),
  maxSnapshots: z.number().int().min(1).max(5000).default(200),
  restoreSloMs: z.number().int().min(1).max(1000).default(80),
});
export type CreateTimelineInput = z.input<typeof CreateTimelineSchema>;

export const UpdateTimelineSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  status: TimelineStatusSchema.optional(),
  compressionCodec: CompressionCodecSchema.optional(),
  maxSnapshots: z.number().int().min(1).max(5000).optional(),
  expectedVersion: z.number().int().min(1),
});
export type UpdateTimelineInput = z.infer<typeof UpdateTimelineSchema>;

export const CreateCheckpointSchema = z.object({
  timelineId: z.string().min(1).max(160),
  label: z.string().min(1).max(160),
  parentSnapshotId: z.string().min(1).max(160).nullable().optional(),
  files: z.array(CheckpointFileEntrySchema).min(1),
});
export type CreateCheckpointInput = z.infer<typeof CreateCheckpointSchema>;

export const RestoreCheckpointSchema = z.object({
  timelineId: z.string().min(1).max(160),
  snapshotId: z.string().min(1).max(160),
});
export type RestoreCheckpointInput = z.infer<typeof RestoreCheckpointSchema>;

export interface TimelinePayload {
  repoRoot: string;
  shadowRefPrefix: string;
  compressionCodec: CompressionCodec;
  maxSnapshots: number;
  restoreSloMs: number;
  snapshotSeq: number;
  lastSnapshotId: string | null;
  lastRestoreSnapshotId: string | null;
  lastRestoreLatencyMs: number | null;
}

export interface DeltaPackStats {
  fileCount: number;
  rawBytes: number;
  deltaBytes: number;
  compressionRatio: number;
}

export interface CreateTimelineResult {
  record: FeatureRecord<TimelinePayload>;
  replayed: boolean;
}

export interface CreateCheckpointResult {
  snapshot: CheckpointSnapshotRow;
  compressionRatio: number;
  replayed: boolean;
}

export interface RestoreCheckpointResult {
  timelineId: string;
  restoredSnapshotId: string;
  shadowRef: string;
  treeSha256: string;
  restoreLatencyMs: number;
  sloMet: boolean;
}
