import {
  buildCloudEvent,
  type CloudEventEnvelope,
  hmacSha256Hex,
  sha256Checksum,
  verifyHmacSha256Hex,
} from "../../src/server/prod/runtime_primitives";
import {
  R36_F13_CLOUDEVENT_SOURCE,
  R36_F13_CLOUDEVENT_TYPE,
  type WorkflowBridgeCreateInput,
} from "./r03_cloudevents_durable_workflow_bridge_schema";

export interface WorkflowBridgeEventData {
  tenantId: string;
  actorId: string;
  workflowId: string;
  targetUrl: string;
  originalEventType: string;
  payload: Record<string, unknown>;
  dataHash: string;
  maxRetries: number;
  degradedFallback: boolean;
}

export interface BuiltWorkflowBridgeEvent {
  envelope: CloudEventEnvelope<WorkflowBridgeEventData>;
  rawBody: string;
  dataHash: string;
  signatureHex: string;
}

export function buildSignedWorkflowBridgeEvent(params: {
  tenantId: string;
  actorId: string;
  input: WorkflowBridgeCreateInput;
  signingSecret: string;
  nowMs?: number;
}): BuiltWorkflowBridgeEvent {
  const dataHash = sha256Checksum(params.input.data);
  const subject =
    params.input.subject ?? `${params.tenantId}:${params.input.workflowId}`;

  const envelope = buildCloudEvent<WorkflowBridgeEventData>({
    type: R36_F13_CLOUDEVENT_TYPE,
    source: R36_F13_CLOUDEVENT_SOURCE,
    subject,
    data: {
      tenantId: params.tenantId,
      actorId: params.actorId,
      workflowId: params.input.workflowId,
      targetUrl: params.input.targetUrl,
      originalEventType: params.input.eventType,
      payload: params.input.data,
      dataHash,
      maxRetries: params.input.maxRetries,
      degradedFallback: Boolean(params.input.simulateDegraded),
    },
    nowMs: params.nowMs,
  });

  const rawBody = JSON.stringify(envelope);
  const signatureHex = hmacSha256Hex(rawBody, params.signingSecret);

  return {
    envelope,
    rawBody,
    dataHash,
    signatureHex,
  };
}

export function verifyWorkflowBridgeSignature(params: {
  rawBody: string;
  signatureHex: string;
  signingSecret: string;
}): boolean {
  return verifyHmacSha256Hex(
    params.rawBody,
    params.signatureHex,
    params.signingSecret,
  );
}

/**
 * Computes deterministic exponential backoff with bounded jitter for outbox retries.
 */
export function computeRetryBackoffMs(params: {
  attempt: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  seedKey?: string;
}): number {
  const baseDelayMs = Math.max(10, params.baseDelayMs ?? 100);
  const maxDelayMs = Math.max(baseDelayMs, params.maxDelayMs ?? 30_000);
  const safeAttempt = Math.max(1, Math.floor(params.attempt));
  const exponentialDelay = Math.min(
    maxDelayMs,
    baseDelayMs * 2 ** (safeAttempt - 1),
  );
  const digest = sha256Checksum(
    `${params.seedKey ?? "default"}:${safeAttempt}`,
  );
  const jitterRatio = Number.parseInt(digest.slice(0, 4), 16) / 0xffff;
  const maxJitterMs = Math.floor(exponentialDelay * 0.25);
  const jitterMs = Math.floor(maxJitterMs * jitterRatio);
  return Math.min(maxDelayMs, Math.max(10, exponentialDelay + jitterMs));
}
