import type { EnterpriseAuditChainRow } from "../../src/server/prod/db_repositories";
import {
  hmacSha256Hex,
  sha256Checksum,
  verifyHmacSha256Hex,
} from "../../src/server/prod/runtime_primitives";
import type { RebacRole } from "./sso_saml_oidc_scim_immutable_audit_log_schema";

export interface RebacTupleMutation {
  object: string;
  relation: RebacRole;
  subject: string;
  action: "write" | "delete";
}

export interface ScimRebacMappingResult {
  tuples: RebacTupleMutation[];
  syncDigest: string;
}

export interface AuditChainVerificationResult {
  valid: boolean;
  checkedCount: number;
  brokenAtSeq?: number;
}

const GENESIS_HASH = "0".repeat(64);

/**
 * Atomically maps SCIM groups to deterministic ReBAC tuple mutations
 * and computes a SHA-256 sync digest for auditability.
 */
export function mapScimGroupsToRebacTuples(
  tenantId: string,
  externalUserId: string,
  groups: readonly string[],
  groupRoleMap: Readonly<Record<string, RebacRole>>,
  active: boolean,
): ScimRebacMappingResult {
  const uniqueGroups = Array.from(new Set(groups)).sort();
  const action: "write" | "delete" = active ? "write" : "delete";
  const object = `tenant:${tenantId}`;
  const subject = `user:${externalUserId}`;

  const tuples: RebacTupleMutation[] = [];
  for (const group of uniqueGroups) {
    const role = groupRoleMap[group];
    if (!role) continue;
    tuples.push({
      object,
      relation: role,
      subject,
      action,
    });
  }

  const syncDigest = sha256Checksum({
    tenantId,
    externalUserId,
    active,
    tuples,
  });

  return { tuples, syncDigest };
}

/**
 * Recomputes SHA-256 checksums across an ordered audit chain to verify
 * prevHash continuity from the genesis hash and entryHash integrity.
 */
export function verifyImmutableAuditChain(
  entries: readonly EnterpriseAuditChainRow[],
): AuditChainVerificationResult {
  let expectedPrevHash = GENESIS_HASH;

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry) break;

    if (entry.prevHash !== expectedPrevHash) {
      return {
        valid: false,
        checkedCount: i + 1,
        brokenAtSeq: entry.seqNum,
      };
    }

    const expectedEntryHash = sha256Checksum({
      tenantId: entry.tenantId,
      seqNum: entry.seqNum,
      actorId: entry.actorId,
      action: entry.action,
      resource: entry.resource,
      prevHash: entry.prevHash,
      payloadJson: entry.payloadJson,
      createdAt: entry.createdAt,
    });

    if (entry.entryHash !== expectedEntryHash) {
      return {
        valid: false,
        checkedCount: i + 1,
        brokenAtSeq: entry.seqNum,
      };
    }

    expectedPrevHash = entry.entryHash;
  }

  return {
    valid: true,
    checkedCount: entries.length,
  };
}

export function signSsoAssertion(payload: string, secret: string): string {
  return hmacSha256Hex(payload, secret);
}

export function verifySsoAssertion(
  payload: string,
  signatureHex: string,
  secret: string,
): boolean {
  return verifyHmacSha256Hex(payload, signatureHex, secret);
}
