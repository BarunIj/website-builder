import crypto from "node:crypto";

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
    .join(",")}}`;
}

export function sha256Checksum(payload: unknown): string {
  return crypto
    .createHash("sha256")
    .update(
      typeof payload === "string" ? payload : canonicalJson(payload),
      "utf8",
    )
    .digest("hex");
}

export function hmacSha256Hex(payload: string, secret: string): string {
  return crypto
    .createHmac("sha256", secret)
    .update(payload, "utf8")
    .digest("hex");
}

export function verifyHmacSha256Hex(
  payload: string,
  expectedHex: string,
  secret: string,
): boolean {
  const actual = hmacSha256Hex(payload, secret);
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expectedHex, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export interface EncryptedEnvelope {
  alg: "aes-256-gcm";
  ivBase64: string;
  tagBase64: string;
  ciphertextBase64: string;
}

export function encryptAes256Gcm(
  plaintext: string,
  keyMaterial: string,
): EncryptedEnvelope {
  const key = crypto.createHash("sha256").update(keyMaterial, "utf8").digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return {
    alg: "aes-256-gcm",
    ivBase64: iv.toString("base64"),
    tagBase64: tag.toString("base64"),
    ciphertextBase64: encrypted.toString("base64"),
  };
}

export function decryptAes256Gcm(
  envelope: EncryptedEnvelope,
  keyMaterial: string,
): string {
  const key = crypto.createHash("sha256").update(keyMaterial, "utf8").digest();
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(envelope.ivBase64, "base64"),
  );
  decipher.setAuthTag(Buffer.from(envelope.tagBase64, "base64"));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(envelope.ciphertextBase64, "base64")),
    decipher.final(),
  ]);
  return decrypted.toString("utf8");
}

export interface DagNode {
  id: string;
  dependsOn: readonly string[];
}

export interface DagValidationResult {
  valid: boolean;
  order: string[];
  cycleNodes: string[];
}

/**
 * Kahn's algorithm for deterministic topological sort & DAG cycle detection.
 */
export function validateDagKahn(
  nodes: readonly DagNode[],
): DagValidationResult {
  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();
  const nodeIds = new Set<string>();

  for (const n of nodes) {
    nodeIds.add(n.id);
    inDegree.set(n.id, 0);
    adj.set(n.id, []);
  }

  for (const n of nodes) {
    for (const dep of n.dependsOn) {
      if (!nodeIds.has(dep)) {
        return { valid: false, order: [], cycleNodes: [n.id, dep] };
      }
      adj.get(dep)!.push(n.id);
      inDegree.set(n.id, (inDegree.get(n.id) ?? 0) + 1);
    }
  }

  const queue: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }
  queue.sort();

  const order: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    order.push(current);
    const nextNodes = adj.get(current) ?? [];
    for (const nxt of nextNodes) {
      const nextDeg = (inDegree.get(nxt) ?? 1) - 1;
      inDegree.set(nxt, nextDeg);
      if (nextDeg === 0) {
        queue.push(nxt);
        queue.sort();
      }
    }
  }

  if (order.length !== nodes.length) {
    const cycleNodes = Array.from(inDegree.entries())
      .filter(([, deg]) => deg > 0)
      .map(([id]) => id)
      .sort();
    return { valid: false, order: [], cycleNodes };
  }

  return { valid: true, order, cycleNodes: [] };
}

/**
 * Per-tenant sliding-window circuit breaker (default: 5 failures in 30s).
 */
export class TenantCircuitBreaker {
  private readonly failures = new Map<string, number[]>();
  private readonly openUntil = new Map<string, number>();

  constructor(
    private readonly failureThreshold = 5,
    private readonly windowMs = 30_000,
    private readonly cooldownMs = 30_000,
    private readonly nowMs: () => number = () => Date.now(),
  ) {}

  isOpen(tenantId: string): boolean {
    const until = this.openUntil.get(tenantId) ?? 0;
    if (until > this.nowMs()) {
      return true;
    }
    if (until > 0) {
      this.openUntil.delete(tenantId);
    }
    return false;
  }

  recordFailure(tenantId: string): boolean {
    const now = this.nowMs();
    const cutoff = now - this.windowMs;
    const recent = (this.failures.get(tenantId) ?? []).filter(
      (t) => t > cutoff,
    );
    recent.push(now);
    this.failures.set(tenantId, recent);
    if (recent.length >= this.failureThreshold) {
      this.openUntil.set(tenantId, now + this.cooldownMs);
      return true;
    }
    return false;
  }

  recordSuccess(tenantId: string): void {
    this.failures.delete(tenantId);
    this.openUntil.delete(tenantId);
  }
}

/**
 * Per-tenant token-bucket rate limiter returning 429 when exhausted.
 */
export class TenantRateLimiter {
  private readonly buckets = new Map<
    string,
    { tokens: number; lastRefillMs: number }
  >();

  constructor(
    private readonly capacity = 60,
    private readonly refillPerSecond = 10,
    private readonly nowMs: () => number = () => Date.now(),
  ) {}

  consume(
    tenantId: string,
    cost = 1,
  ): { allowed: boolean; remaining: number; retryAfterSec: number } {
    const now = this.nowMs();
    const existing = this.buckets.get(tenantId) ?? {
      tokens: this.capacity,
      lastRefillMs: now,
    };
    const elapsedSec = Math.max(0, (now - existing.lastRefillMs) / 1000);
    const refilled = Math.min(
      this.capacity,
      existing.tokens + elapsedSec * this.refillPerSecond,
    );
    if (refilled < cost) {
      const deficit = cost - refilled;
      const retryAfterSec = Math.max(
        1,
        Math.ceil(deficit / this.refillPerSecond),
      );
      this.buckets.set(tenantId, { tokens: refilled, lastRefillMs: now });
      return { allowed: false, remaining: 0, retryAfterSec };
    }
    const remaining = refilled - cost;
    this.buckets.set(tenantId, { tokens: remaining, lastRefillMs: now });
    return {
      allowed: true,
      remaining: Math.floor(remaining),
      retryAfterSec: 0,
    };
  }
}

export interface CloudEventEnvelope<T = unknown> {
  specversion: "1.0";
  id: string;
  source: string;
  type: string;
  subject: string;
  time: string;
  datacontenttype: "application/json";
  data: T;
}

export function buildCloudEvent<T>(params: {
  type: string;
  source: string;
  subject: string;
  data: T;
  nowMs?: number;
}): CloudEventEnvelope<T> {
  return {
    specversion: "1.0",
    id: crypto.randomUUID(),
    source: params.source,
    type: params.type,
    subject: params.subject,
    time: new Date(params.nowMs ?? Date.now()).toISOString(),
    datacontenttype: "application/json",
    data: params.data,
  };
}

export function formatSseStream(
  events: ReadonlyArray<{ event: string; id?: string; data: unknown }>,
): string {
  return events
    .map((ev) => {
      const lines: string[] = [];
      if (ev.id) lines.push(`id: ${ev.id}`);
      lines.push(`event: ${ev.event}`);
      lines.push(`data: ${JSON.stringify(ev.data)}`);
      return `${lines.join("\n")}\n\n`;
    })
    .join("");
}
