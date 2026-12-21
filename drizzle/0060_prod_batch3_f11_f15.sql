-- Batch 3 (R36-F11..R36-F15) Production SQLite Migration
-- Includes 5 feature state tables + 2 normalized supporting tables

CREATE TABLE IF NOT EXISTS website_builder_telemetry_slo_windows_f11 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  audit_checksum TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, idempotency_key)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f11_tenant_status
  ON website_builder_telemetry_slo_windows_f11 (tenant_id, status);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_mcp_tool_invocations_f12 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  audit_checksum TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, idempotency_key)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f12_tenant_status
  ON website_builder_mcp_tool_invocations_f12 (tenant_id, status);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_cloudevents_outbox_f13 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  audit_checksum TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, idempotency_key)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f13_tenant_status
  ON website_builder_cloudevents_outbox_f13 (tenant_id, status);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_search_sync_checkpoints_f14 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  audit_checksum TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, idempotency_key)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f14_tenant_status
  ON website_builder_search_sync_checkpoints_f14 (tenant_id, status);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_ci_quality_snapshots_f15 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  audit_checksum TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, idempotency_key)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f15_tenant_status
  ON website_builder_ci_quality_snapshots_f15 (tenant_id, status);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f13_workflow_outbox (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  target_url TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  envelope_json TEXT NOT NULL,
  signature_hex TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_retries INTEGER NOT NULL DEFAULT 3,
  next_attempt_at INTEGER NOT NULL,
  receipt_hash TEXT,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f13_outbox_tenant_status_due
  ON website_builder_f13_workflow_outbox (tenant_id, status, next_attempt_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f14_search_documents (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  tokens_json TEXT NOT NULL,
  embedding_json TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, doc_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f14_doc_tenant
  ON website_builder_f14_search_documents (tenant_id);
