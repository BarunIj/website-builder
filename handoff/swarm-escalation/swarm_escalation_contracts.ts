import type {
  EscalationHandoffRow,
  FeatureRecord,
} from "../../src/server/prod/db_repositories";
import type { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";

export const R36_F67_FEATURE_ID = "R36-F67";

export type EscalationStatus =
  | "draft"
  | "ready"
  | "handed_off"
  | "degraded"
  | "archived";

export type RepoAclRole = "owner" | "maintainer" | "editor" | "viewer";

export type TargetSwarm =
  | "r11_autonomous_swarm"
  | "r11_refactor_swarm"
  | "r11_security_swarm"
  | (string & {});

export interface EscalationPayload {
  name: string;
  projectId: string;
  repoId: string;
  targetSwarm: TargetSwarm;
  prdMarkdown: string;
  astMap: Record<string, unknown>;
  gitRef: string;
  mcpServerId: string;
  notes?: string;
  handoffCount: number;
  lastHandoffBundleSha256?: string;
  lastHandoffAt?: number;
}

export interface CreateEscalationInput {
  name: string;
  idempotencyKey: string;
  projectId: string;
  repoId: string;
  targetSwarm?: TargetSwarm;
  prdMarkdown: string;
  astMap: Record<string, unknown>;
  gitRef?: string;
  mcpServerId?: string;
  notes?: string;
  status?: EscalationStatus;
}

export interface CreateEscalationResult {
  record: FeatureRecord<EscalationPayload>;
  replayed: boolean;
}

export interface UpdateEscalationInput {
  expectedVersion: number;
  status?: EscalationStatus;
  name?: string;
  targetSwarm?: TargetSwarm;
  prdMarkdown?: string;
  astMap?: Record<string, unknown>;
  gitRef?: string;
  mcpServerId?: string;
  notes?: string;
}

export interface TriggerHandoffInput {
  actorRole: RepoAclRole;
  targetSwarm?: TargetSwarm;
  prdMarkdownOverride?: string;
  astMapOverride?: Record<string, unknown>;
  gitRefOverride?: string;
  baseCommit?: string;
  mcpEndpoint?: string;
  includeDiffSummary?: boolean;
  simulateFailure?: boolean;
}

export interface McpGitBundleDescriptor {
  format: "git-bundle-v2";
  repoId: string;
  gitRef: string;
  baseCommit?: string;
  includeDiffSummary: boolean;
}

export interface McpContextExportDescriptor {
  prdIncluded: boolean;
  prdCharCount: number;
  prdSha256: string;
  astMapIncluded: boolean;
  astNodeCount: number;
  astMapSha256: string;
}

export interface McpHandoffManifest {
  protocolVersion: "mcp-handoff/1.0";
  featureId: typeof R36_F67_FEATURE_ID;
  escalationId: string;
  tenantId: string;
  actorId: string;
  targetSwarm: TargetSwarm;
  mcpServerId: string;
  mcpEndpoint: string;
  gitBundle: McpGitBundleDescriptor;
  contextExport: McpContextExportDescriptor;
  bundleSha256: string;
  createdAt: number;
}

export interface HandoffExecutionResult {
  escalation: FeatureRecord<EscalationPayload>;
  handoff: EscalationHandoffRow;
  manifest: McpHandoffManifest;
  degraded: boolean;
  circuitOpen: boolean;
  fallbackReason: string | null;
  latencyMs: number;
}

export interface SwarmEscalationServiceOptions {
  nowMs?: () => number;
  circuitBreaker?: TenantCircuitBreaker;
}

export class SwarmEscalationError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly statusCode: number,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class SwarmEscalationAccessDeniedError extends SwarmEscalationError {
  constructor(
    public readonly actorRole: string,
    public readonly tenantId: string,
    public readonly escalationId: string,
  ) {
    super(
      `R22 repo ACL denied handoff for role "${actorRole}" on escalation "${escalationId}" in tenant "${tenantId}".`,
      "ACCESS_DENIED",
      403,
    );
  }
}

export class SwarmEscalationNotFoundError extends SwarmEscalationError {
  constructor(
    public readonly tenantId: string,
    public readonly escalationId: string,
  ) {
    super(
      `Escalation "${escalationId}" not found for tenant "${tenantId}".`,
      "NOT_FOUND",
      404,
    );
  }
}

export class SwarmEscalationValidationError extends SwarmEscalationError {
  constructor(message: string) {
    super(message, "VALIDATION_ERROR", 400);
  }
}
