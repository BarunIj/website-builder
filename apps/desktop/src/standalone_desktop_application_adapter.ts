import { sha256Checksum } from "../../../src/server/prod/runtime_primitives";
import type { ConflictResolutionStrategy } from "./standalone_desktop_application_schema";

export const DESKTOP_IPC_HOST_PATH =
  "invoke://local/standalone_desktop_app_dyad_native_local_first_d";

export const DESKTOP_COLD_LAUNCH_SLA_MS = 1500;
export const DESKTOP_IDLE_RAM_SLA_MB = 180;

export type DeltaConflictWinner = "in_sync" | "local" | "remote";

export interface DeltaConflictResolution {
  hasConflict: boolean;
  winner: DeltaConflictWinner;
  resolution: string;
  diffSha256: string;
}

/**
 * Deterministic delta conflict resolver returning the winning side and a
 * canonical SHA-256 digest of the diff tuple.
 */
export function resolveDeltaConflict(params: {
  deviceId: string;
  entityPath: string;
  localSeq: number;
  remoteSeq: number;
  strategy: ConflictResolutionStrategy;
}): DeltaConflictResolution {
  const { deviceId, entityPath, localSeq, remoteSeq, strategy } = params;
  const hasConflict = localSeq !== remoteSeq;

  let winner: DeltaConflictWinner;
  let resolution: string;

  if (!hasConflict) {
    winner = "in_sync";
    resolution = "in-sync";
  } else if (strategy === "prefer-local") {
    winner = "local";
    resolution = "prefer-local";
  } else if (strategy === "prefer-remote") {
    winner = "remote";
    resolution = "prefer-remote";
  } else {
    winner = localSeq > remoteSeq ? "local" : "remote";
    resolution = `last-write-wins:${winner}`;
  }

  const diffSha256 = sha256Checksum({
    deviceId,
    entityPath,
    localSeq,
    remoteSeq,
    strategy,
    winner,
  });

  return {
    hasConflict,
    winner,
    resolution,
    diffSha256,
  };
}

/**
 * Builds a canonical local desktop IPC invocation URI.
 */
export function buildDesktopIpcUri(
  action: string,
  params?: Record<string, string | number | boolean>,
): string {
  const trimmed = action.trim().replace(/^\/+|\/+$/g, "");
  if (!trimmed) {
    throw new Error("DESKTOP_IPC_ACTION_REQUIRED");
  }
  const encodedPath = trimmed
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  const baseUri = `${DESKTOP_IPC_HOST_PATH}/${encodedPath}`;
  if (!params || Object.keys(params).length === 0) {
    return baseUri;
  }
  const sortedKeys = Object.keys(params).sort();
  const query = sortedKeys
    .map(
      (key) =>
        `${encodeURIComponent(key)}=${encodeURIComponent(String(params[key]))}`,
    )
    .join("&");
  return `${baseUri}?${query}`;
}

export interface NativePerformanceMetrics {
  coldLaunchMs: number;
  idleRamMb: number;
}

export interface NativePerformanceSlaReport {
  coldLaunchMs: number;
  idleRamMb: number;
  coldLaunchOk: boolean;
  idleRamOk: boolean;
  withinSla: boolean;
  violations: string[];
}

/**
 * Validates native desktop runtime telemetry against strict SLA budgets:
 * coldLaunchMs < 1500 and idleRamMb < 180.
 */
export function checkNativePerformanceSla(
  metrics: NativePerformanceMetrics,
): NativePerformanceSlaReport {
  const coldLaunchOk = metrics.coldLaunchMs < DESKTOP_COLD_LAUNCH_SLA_MS;
  const idleRamOk = metrics.idleRamMb < DESKTOP_IDLE_RAM_SLA_MB;
  const violations: string[] = [];

  if (!coldLaunchOk) {
    violations.push(
      `coldLaunchMs (${metrics.coldLaunchMs}) must be < ${DESKTOP_COLD_LAUNCH_SLA_MS}`,
    );
  }
  if (!idleRamOk) {
    violations.push(
      `idleRamMb (${metrics.idleRamMb}) must be < ${DESKTOP_IDLE_RAM_SLA_MB}`,
    );
  }

  return {
    coldLaunchMs: metrics.coldLaunchMs,
    idleRamMb: metrics.idleRamMb,
    coldLaunchOk,
    idleRamOk,
    withinSla: coldLaunchOk && idleRamOk,
    violations,
  };
}
