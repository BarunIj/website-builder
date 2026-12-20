import { sha256Checksum } from "../../src/server/prod/runtime_primitives";

export interface EdgeCacheEntry<T = unknown> {
  key: string;
  tenantId: string;
  etag: string;
  value: T;
  surrogateTags: string[];
  expiresAtMs: number;
  createdAtMs: number;
  hitCount: number;
}

export interface AdaptiveLruStats {
  size: number;
  maxEntries: number;
  hits: number;
  misses: number;
  evictions: number;
  coalescedRequests: number;
  hitRate: number;
}

export interface LatencyReductionReport {
  baselineP95Ms: number;
  optimizedP95Ms: number;
  reductionPercent: number;
  meetsSlaTarget: boolean;
  sampleCount: number;
  digestSha256: string;
}

export function buildTenantCacheKey(tenantId: string, rawKey: string): string {
  return `${tenantId}::${sha256Checksum({ tenantId, rawKey }).slice(0, 32)}`;
}

export function computePercentile(
  samples: readonly number[],
  percentile: number,
): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = Math.ceil((percentile / 100) * sorted.length) - 1;
  const idx = Math.max(0, Math.min(sorted.length - 1, rank));
  return sorted[idx] ?? 0;
}

export function evaluateLatencyReduction(params: {
  baselineP95Ms: number;
  measuredSamplesMs: readonly number[];
  targetReductionPercent?: number;
}): LatencyReductionReport {
  const target = params.targetReductionPercent ?? 40;
  const optimizedP95Ms = computePercentile(params.measuredSamplesMs, 95);
  const rawReduction =
    params.baselineP95Ms > 0
      ? ((params.baselineP95Ms - optimizedP95Ms) / params.baselineP95Ms) * 100
      : 0;
  const reductionPercent = Math.round(rawReduction * 100) / 100;
  const digestSha256 = sha256Checksum({
    baselineP95Ms: params.baselineP95Ms,
    optimizedP95Ms,
    reductionPercent,
    sampleCount: params.measuredSamplesMs.length,
  });
  return {
    baselineP95Ms: params.baselineP95Ms,
    optimizedP95Ms,
    reductionPercent,
    meetsSlaTarget: reductionPercent >= target,
    sampleCount: params.measuredSamplesMs.length,
    digestSha256,
  };
}

/**
 * Tenant-isolated adaptive LRU cache with TTL expiry, surrogate-tag invalidation,
 * and singleflight request coalescing for concurrent cache misses.
 */
export class SingleflightAdaptiveLruCache {
  private readonly store = new Map<string, EdgeCacheEntry>();
  private readonly inflight = new Map<string, Promise<EdgeCacheEntry>>();
  private hits = 0;
  private misses = 0;
  private evictions = 0;
  private coalescedRequests = 0;

  constructor(private readonly maxEntries = 1000) {}

  get(
    tenantId: string,
    rawKey: string,
    nowMs = Date.now(),
  ): EdgeCacheEntry | null {
    const scopedKey = buildTenantCacheKey(tenantId, rawKey);
    const entry = this.store.get(scopedKey);
    if (!entry) {
      this.misses += 1;
      return null;
    }
    if (entry.expiresAtMs <= nowMs) {
      this.store.delete(scopedKey);
      this.misses += 1;
      return null;
    }
    // Refresh LRU order
    this.store.delete(scopedKey);
    entry.hitCount += 1;
    this.store.set(scopedKey, entry);
    this.hits += 1;
    return entry;
  }

  set<T>(params: {
    tenantId: string;
    rawKey: string;
    value: T;
    ttlSeconds: number;
    surrogateTags?: string[];
    nowMs?: number;
  }): EdgeCacheEntry<T> {
    const now = params.nowMs ?? Date.now();
    const scopedKey = buildTenantCacheKey(params.tenantId, params.rawKey);
    if (this.store.has(scopedKey)) {
      this.store.delete(scopedKey);
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey);
        this.evictions += 1;
      }
    }
    const etag = `"${sha256Checksum(params.value).slice(0, 24)}"`;
    const entry: EdgeCacheEntry<T> = {
      key: params.rawKey,
      tenantId: params.tenantId,
      etag,
      value: params.value,
      surrogateTags: [...(params.surrogateTags ?? [])],
      expiresAtMs: now + params.ttlSeconds * 1000,
      createdAtMs: now,
      hitCount: 0,
    };
    this.store.set(scopedKey, entry);
    return entry;
  }

  async fetchSingleflight<T>(params: {
    tenantId: string;
    rawKey: string;
    ttlSeconds: number;
    surrogateTags?: string[];
    loader: () => Promise<T>;
    nowMs?: number;
  }): Promise<{
    entry: EdgeCacheEntry<T>;
    cacheStatus: "HIT" | "MISS" | "COALESCED";
  }> {
    const existing = this.get(params.tenantId, params.rawKey, params.nowMs);
    if (existing) {
      return { entry: existing as EdgeCacheEntry<T>, cacheStatus: "HIT" };
    }
    const scopedKey = buildTenantCacheKey(params.tenantId, params.rawKey);
    const pending = this.inflight.get(scopedKey);
    if (pending) {
      this.coalescedRequests += 1;
      const entry = (await pending) as EdgeCacheEntry<T>;
      return { entry, cacheStatus: "COALESCED" };
    }
    const promise = (async () => {
      const value = await params.loader();
      return this.set({
        tenantId: params.tenantId,
        rawKey: params.rawKey,
        value,
        ttlSeconds: params.ttlSeconds,
        surrogateTags: params.surrogateTags,
        nowMs: params.nowMs,
      });
    })();
    this.inflight.set(scopedKey, promise);
    try {
      const entry = await promise;
      return { entry, cacheStatus: "MISS" };
    } finally {
      this.inflight.delete(scopedKey);
    }
  }

  purgeBySurrogateTag(tenantId: string, surrogateTag: string): number {
    let purged = 0;
    for (const [scopedKey, entry] of this.store.entries()) {
      if (
        entry.tenantId === tenantId &&
        entry.surrogateTags.includes(surrogateTag)
      ) {
        this.store.delete(scopedKey);
        purged += 1;
      }
    }
    return purged;
  }

  stats(): AdaptiveLruStats {
    const total = this.hits + this.misses;
    return {
      size: this.store.size,
      maxEntries: this.maxEntries,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      coalescedRequests: this.coalescedRequests,
      hitRate: total > 0 ? Math.round((this.hits / total) * 10000) / 10000 : 0,
    };
  }
}
