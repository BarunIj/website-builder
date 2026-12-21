-- Batch 6 (R36-F26..R36-F30) Production Schema Migration
-- Part of #2 (R36-F26, R36-F27, R36-F28, R36-F29, R36-F30)

CREATE TABLE IF NOT EXISTS website_builder_comms_delivery_log_f26 (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  audit_checksum TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS uniq_wb_f26_tenant_idem ON website_builder_comms_delivery_log_f26 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f26_tenant_updated ON website_builder_comms_delivery_log_f26 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_enterprise_scim_sync_f27 (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  audit_checksum TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS uniq_wb_f27_tenant_idem ON website_builder_enterprise_scim_sync_f27 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f27_tenant_updated ON website_builder_enterprise_scim_sync_f27 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_graph_sync_entities_f28 (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  audit_checksum TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS uniq_wb_f28_tenant_idem ON website_builder_graph_sync_entities_f28 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f28_tenant_updated ON website_builder_graph_sync_entities_f28 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_audio_media_sessions_f29 (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  audit_checksum TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS uniq_wb_f29_tenant_idem ON website_builder_audio_media_sessions_f29 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f29_tenant_updated ON website_builder_audio_media_sessions_f29 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_ocr_extraction_jobs_f30 (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  audit_checksum TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS uniq_wb_f30_tenant_idem ON website_builder_ocr_extraction_jobs_f30 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f30_tenant_updated ON website_builder_ocr_extraction_jobs_f30 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f27_audit_chain (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  seq_num INTEGER NOT NULL,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  resource TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  entry_hash TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(tenant_id, seq_num)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f27_audit_tenant_seq ON website_builder_f27_audit_chain(tenant_id, seq_num);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f28_graph_edges (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  source_entity TEXT NOT NULL,
  relation TEXT NOT NULL,
  target_entity TEXT NOT NULL,
  weight REAL NOT NULL DEFAULT 1.0,
  metadata_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f28_edges_tenant_src ON website_builder_f28_graph_edges(tenant_id, source_entity);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f28_edges_tenant_tgt ON website_builder_f28_graph_edges(tenant_id, target_entity);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f29_voice_chunks (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  seq_num INTEGER NOT NULL,
  codec TEXT NOT NULL,
  sample_rate INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  chunk_sha256 TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f29_chunks_tenant_sess ON website_builder_f29_voice_chunks(tenant_id, session_id, seq_num);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f30_ocr_pages (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  page_num INTEGER NOT NULL,
  engine_used TEXT NOT NULL,
  confidence_bps INTEGER NOT NULL,
  markdown_text TEXT NOT NULL,
  boxes_json TEXT NOT NULL,
  page_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f30_pages_tenant_job ON website_builder_f30_ocr_pages(tenant_id, job_id, page_num);
