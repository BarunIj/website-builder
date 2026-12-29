import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import type {
  CheckpointFileEntry,
  DeltaPackStats,
} from "./git_checkpoint_timetravel_schema";

function sortFilesCanonically(
  files: readonly CheckpointFileEntry[],
): CheckpointFileEntry[] {
  return [...files].sort((a, b) => a.path.localeCompare(b.path));
}

function serializeCanonicalBundle(
  files: readonly CheckpointFileEntry[],
): string {
  return sortFilesCanonically(files)
    .map((entry) => `${entry.path}\0${entry.content}`)
    .join("\n");
}

/**
 * Computes a deterministic SHA-256 hex digest over sorted `path\0sha256(content)\n` entries.
 */
export function computeTreeSha256(
  files: readonly CheckpointFileEntry[],
): string {
  const manifest = sortFilesCanonically(files)
    .map((entry) => {
      const contentHash = createHash("sha256")
        .update(entry.content, "utf8")
        .digest("hex");
      return `${entry.path}\0${contentHash}\n`;
    })
    .join("");
  return createHash("sha256").update(manifest, "utf8").digest("hex");
}

/**
 * Measures real raw and deflate-compressed byte sizes for a canonical file bundle.
 * Clamps `deltaBytes <= rawBytes` so tiny inputs with zlib framing overhead never exceed raw size.
 */
export function computeDeltaPackStats(
  files: readonly CheckpointFileEntry[],
): DeltaPackStats {
  const canonicalBundle = serializeCanonicalBundle(files);
  const rawBuffer = Buffer.from(canonicalBundle, "utf8");
  const rawBytes = rawBuffer.byteLength;
  const compressed = deflateSync(rawBuffer);
  const deltaBytes =
    rawBytes === 0 ? 0 : Math.min(compressed.byteLength, rawBytes);
  const compressionRatio =
    rawBytes === 0 ? 1 : Number((deltaBytes / rawBytes).toFixed(4));

  return {
    fileCount: files.length,
    rawBytes,
    deltaBytes,
    compressionRatio,
  };
}

/**
 * Builds a deterministic shadow Git reference path for a checkpoint snapshot.
 */
export function buildShadowRef(
  prefix: string,
  timelineId: string,
  seq: number,
): string {
  const normalizedPrefix = prefix.replace(/\/+$/, "");
  return `${normalizedPrefix}/${timelineId}/snap-${seq}`;
}
