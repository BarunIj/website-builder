import { sha256Checksum } from "../../src/server/prod/runtime_primitives";
import type { OtelTelemetryCreateInput } from "./r07_telemetry_error_usage_metering_hook_schema";
import type { OtelSloWindowEvaluation } from "./r07_telemetry_error_usage_metering_hook_adapter";

type Batch = { key: string; count: number; payload: string };
export class OtlpQueue {
  private readonly pending: Batch[] = [];
  private readonly known = new Set<string>();
  private count = 0;
  private active?: Promise<void>;
  dropped = 0;
  failures = 0;
  sent = 0;
  constructor(
    private endpoint: string,
    private send: typeof fetch = fetch,
    private capacity = 1000,
  ) {
    const url = new URL(endpoint);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      capacity < 1 ||
      capacity > 1000
    )
      throw new Error("Invalid OTLP collector");
  }
  add(
    tenant: string,
    receipt: string,
    input: OtelTelemetryCreateInput,
    evaluation: OtelSloWindowEvaluation,
  ) {
    const key = sha256Checksum([tenant, receipt]);
    if (this.known.has(key)) return;
    const now = BigInt(Date.now()) * 1000000n;
    const spans = [];
    for (const [i, d] of evaluation.decisions.entries()) {
      if (!d.sampled) continue;
      if (this.count + spans.length >= this.capacity) {
        this.dropped++;
        continue;
      }
      const span = input.spans[i];
      spans.push({
        traceId: sha256Checksum([tenant, d.traceId]).slice(0, 32),
        spanId: sha256Checksum([tenant, d.traceId, d.spanId]).slice(0, 16),
        name: "website_builder.operation",
        kind: 2,
        startTimeUnixNano: String(
          now - BigInt(Math.round(span.latencyMs * 1e6)),
        ),
        endTimeUnixNano: String(now),
        status: { code: span.error || span.statusCode >= 500 ? 2 : 1 },
        attributes: [
          {
            key: "http.response.status_code",
            value: { intValue: String(span.statusCode) },
          },
          { key: "sampling.reason", value: { stringValue: d.reason } },
        ],
      });
    }
    if (!spans.length) return;
    this.known.add(key);
    this.count += spans.length;
    this.pending.push({
      key,
      count: spans.length,
      payload: JSON.stringify({
        resourceSpans: [
          { scopeSpans: [{ scope: { name: "website-builder" }, spans }] },
        ],
      }),
    });
    void this.flush();
  }
  flush() {
    this.active ??= this.drain().finally(() => {
      this.active = undefined;
      if (this.pending.length) void this.flush();
    });
    return this.active;
  }
  private async drain() {
    while (this.pending.length) {
      const batch = this.pending[0];
      let delivered = false;
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          const r = await this.send(this.endpoint, {
            method: "POST",
            redirect: "error",
            headers: {
              "content-type": "application/json",
              "idempotency-key": batch.key,
            },
            body: batch.payload,
            signal: AbortSignal.timeout(5000),
          });
          await r.body?.cancel();
          if (r.ok) {
            delivered = true;
            break;
          }
          if (r.status !== 429 && r.status < 500) break;
        } catch {
          this.failures++;
        }
        if (attempt < 3)
          await new Promise((resolve) =>
            setTimeout(resolve, Math.random() * 50 * 2 ** attempt),
          );
      }
      if (delivered) this.sent += batch.count;
      else this.dropped += batch.count;
      this.known.delete(batch.key);
      this.pending.shift();
      this.count -= batch.count;
    }
  }
}
