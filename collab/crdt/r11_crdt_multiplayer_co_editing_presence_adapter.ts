import { sha256Checksum } from "../../src/server/prod/runtime_primitives";
import type { PresenceSelection } from "./r11_crdt_multiplayer_co_editing_presence_schema";

export interface LwwRegister {
  value: unknown;
  lamportClock: number;
  clientId: string;
}

export type LwwStateMap = Record<string, LwwRegister>;
export type VectorClock = Record<string, number>;

export interface MergeLwwResult {
  merged: LwwStateMap;
  vectorClock: VectorClock;
  snapshotSha256: string;
}

export interface StateVectorDiff {
  missingKeys: string[];
  remoteAhead: Record<string, { localClock: number; remoteClock: number }>;
}

export interface PresencePeer {
  clientId: string;
  actorName: string;
  cursorLine: number;
  cursorCol: number;
  selection?: PresenceSelection;
  lastSeenMs: number;
}

/**
 * Deterministic Last-Writer-Wins (LWW) map merge.
 * Higher lamportClock wins; ties are broken by lexicographical clientId order.
 */
export function mergeLwwState(
  base: LwwStateMap,
  incoming: Record<string, unknown>,
  incomingClock: number,
  incomingClientId: string,
): MergeLwwResult {
  const merged: LwwStateMap = {};
  const vectorClock: VectorClock = {};

  for (const [key, reg] of Object.entries(base)) {
    merged[key] = {
      value: reg.value,
      lamportClock: reg.lamportClock,
      clientId: reg.clientId,
    };
    const seen = vectorClock[reg.clientId] ?? 0;
    if (reg.lamportClock > seen) {
      vectorClock[reg.clientId] = reg.lamportClock;
    }
  }

  const prevClientClock = vectorClock[incomingClientId] ?? 0;
  if (incomingClock > prevClientClock) {
    vectorClock[incomingClientId] = incomingClock;
  }

  for (const [key, value] of Object.entries(incoming)) {
    const existing = merged[key];
    const shouldReplace =
      !existing ||
      incomingClock > existing.lamportClock ||
      (incomingClock === existing.lamportClock &&
        incomingClientId > existing.clientId);

    if (shouldReplace) {
      merged[key] = {
        value,
        lamportClock: incomingClock,
        clientId: incomingClientId,
      };
    }
  }

  const snapshotSha256 = sha256Checksum(merged);

  return { merged, vectorClock, snapshotSha256 };
}

/**
 * Computes client clocks where remoteClock is ahead of localClock.
 */
export function computeStateVectorDiff(
  localClock: VectorClock,
  remoteClock: VectorClock,
): StateVectorDiff {
  const missingKeys: string[] = [];
  const remoteAhead: Record<
    string,
    { localClock: number; remoteClock: number }
  > = {};

  const remoteKeys = Object.keys(remoteClock).sort();
  for (const clientId of remoteKeys) {
    const remoteVal = remoteClock[clientId] ?? 0;
    const localVal = localClock[clientId] ?? 0;
    if (remoteVal > localVal) {
      missingKeys.push(clientId);
      remoteAhead[clientId] = {
        localClock: localVal,
        remoteClock: remoteVal,
      };
    }
  }

  return { missingKeys, remoteAhead };
}

/**
 * Removes presence cursors whose lastSeenMs is older than ttlMs relative to nowMs.
 */
export function pruneExpiredPresence(
  peers: Record<string, PresencePeer>,
  nowMs: number,
  ttlMs: number,
): Record<string, PresencePeer> {
  const active: Record<string, PresencePeer> = {};
  for (const [clientId, peer] of Object.entries(peers)) {
    if (nowMs - peer.lastSeenMs <= ttlMs) {
      active[clientId] = { ...peer };
    }
  }
  return active;
}
