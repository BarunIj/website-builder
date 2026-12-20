import { sha256Checksum } from "../../src/server/prod/runtime_primitives";
import type { AstClickToEditOperation } from "./ast_tagged_visual_click_to_edit_mode_schema";

export const AST_SYNC_UNAVAILABLE_CODE = "OWN13_AST_SYNC_UNAVAILABLE" as const;

export class AstSyncUnavailableError extends Error {
  readonly code = AST_SYNC_UNAVAILABLE_CODE;

  constructor(
    message = `${AST_SYNC_UNAVAILABLE_CODE}: AST sync reconciliation unavailable`,
  ) {
    super(message);
    this.name = "AstSyncUnavailableError";
  }
}

export interface AstSyncReconcileInput {
  tenantId: string;
  actorId: string;
  filePath: string;
  astNodeId: string;
  incomingLamportClock: number;
  existingLamportClock?: number;
  incomingVectorClock?: Record<string, number>;
  existingVectorClock?: Record<string, number>;
  existingProps?: Record<string, string>;
  operations: readonly AstClickToEditOperation[];
  simulateDegraded?: boolean;
}

export interface AstSyncReconcileResult {
  lamportClock: number;
  vectorClock: Record<string, number>;
  compactedProps: Record<string, string>;
  appliedOperations: AstClickToEditOperation[];
  snapshotDigest: string;
  compactedCount: number;
}

export interface AstSyncAdapter {
  reconcile(input: AstSyncReconcileInput): AstSyncReconcileResult;
}

function mergeVectorClocks(
  existing: Record<string, number> | undefined,
  incoming: Record<string, number> | undefined,
  actorId: string,
): Record<string, number> {
  const combined: Record<string, number> = {};

  if (existing) {
    for (const key of Object.keys(existing)) {
      const value = existing[key];
      if (value !== undefined) {
        combined[key] = value;
      }
    }
  }

  if (incoming) {
    for (const key of Object.keys(incoming)) {
      const value = incoming[key];
      if (value !== undefined) {
        const current = combined[key] ?? 0;
        combined[key] = value > current ? value : current;
      }
    }
  }

  combined[actorId] = (combined[actorId] ?? 0) + 1;

  const canonicalClock: Record<string, number> = {};
  for (const key of Object.keys(combined).sort()) {
    const value = combined[key];
    if (value !== undefined) {
      canonicalClock[key] = value;
    }
  }

  return canonicalClock;
}

export class DefaultAstSyncAdapter implements AstSyncAdapter {
  reconcile(input: AstSyncReconcileInput): AstSyncReconcileResult {
    if (input.simulateDegraded === true) {
      throw new AstSyncUnavailableError();
    }

    const lamportClock =
      input.existingLamportClock !== undefined
        ? Math.max(input.existingLamportClock, input.incomingLamportClock) + 1
        : Math.max(1, input.incomingLamportClock);

    const vectorClock = mergeVectorClocks(
      input.existingVectorClock,
      input.incomingVectorClock,
      input.actorId,
    );

    const workingProps: Record<string, string> = {};
    if (input.existingProps) {
      for (const prop of Object.keys(input.existingProps)) {
        const value = input.existingProps[prop];
        if (value !== undefined) {
          workingProps[prop] = value;
        }
      }
    }

    const firstPreviousByProp: Record<string, string | undefined> = {};
    const touchedProps: Record<string, boolean> = {};

    for (const op of input.operations) {
      if (!touchedProps[op.prop]) {
        touchedProps[op.prop] = true;
        firstPreviousByProp[op.prop] =
          op.previousValue !== undefined
            ? op.previousValue
            : workingProps[op.prop];
      }
      workingProps[op.prop] = op.nextValue;
    }

    const canonicalPropKeys = Object.keys(workingProps).sort();
    const compactedProps: Record<string, string> = {};
    for (const prop of canonicalPropKeys) {
      const value = workingProps[prop];
      if (value !== undefined) {
        compactedProps[prop] = value;
      }
    }

    const appliedOperations: AstClickToEditOperation[] = Object.keys(
      touchedProps,
    )
      .sort()
      .map((prop) => {
        const previousValue = firstPreviousByProp[prop];
        const nextValue = compactedProps[prop] ?? "";
        return previousValue !== undefined
          ? { prop, previousValue, nextValue }
          : { prop, nextValue };
      });

    const snapshotDigest = sha256Checksum({
      tenantId: input.tenantId,
      filePath: input.filePath,
      astNodeId: input.astNodeId,
      lamportClock,
      vectorClock,
      compactedProps,
    });

    return {
      lamportClock,
      vectorClock,
      compactedProps,
      appliedOperations,
      snapshotDigest,
      compactedCount: canonicalPropKeys.length,
    };
  }
}
