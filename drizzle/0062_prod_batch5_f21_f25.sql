-- Batch 5 (R36-F21..R36-F25) Production Schema Migration
-- Part of #2 (R36-F21, R36-F22, R36-F23, R36-F24, R36-F25)

CREATE TABLE IF NOT EXISTS website_builder_perf_benchmark_runs_f21 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uniq_wb_f21_tenant_idem ON website_builder_perf_benchmark_runs_f21 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f21_tenant_updated ON website_builder_perf_benchmark_runs_f21 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_collab_crdt_snapshots_f22 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uniq_wb_f22_tenant_idem ON website_builder_collab_crdt_snapshots_f22 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f22_tenant_updated ON website_builder_collab_crdt_snapshots_f22 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_report_schedules_f23 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uniq_wb_f23_tenant_idem ON website_builder_report_schedules_f23 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f23_tenant_updated ON website_builder_report_schedules_f23 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_document_export_jobs_f24 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uniq_wb_f24_tenant_idem ON website_builder_document_export_jobs_f24 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f24_tenant_updated ON website_builder_document_export_jobs_f24 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_experiment_assignments_f25 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uniq_wb_f25_tenant_idem ON website_builder_experiment_assignments_f25 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f25_tenant_updated ON website_builder_experiment_assignments_f25 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f22_crdt_deltas (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  lamport_clock INTEGER NOT NULL,
  vector_clock_json TEXT NOT NULL,
  delta_json TEXT NOT NULL,
  delta_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f22_deltas_tenant_doc ON website_builder_f22_crdt_deltas(tenant_id, doc_id, lamport_clock);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f23_embed_tokens (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  dashboard_id TEXT NOT NULL,
  jti TEXT NOT NULL,
  subject TEXT NOT NULL,
  rls_filter_json TEXT NOT NULL,
  token_sha256 TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE(tenant_id, jti)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f23_embed_tenant_dash ON website_builder_f23_embed_tokens(tenant_id, dashboard_id);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f24_pdf_artifacts (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  title TEXT NOT NULL,
  page_count INTEGER NOT NULL,
  byte_size INTEGER NOT NULL,
  pdf_sha256 TEXT NOT NULL,
  deterministic INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f24_pdf_tenant_job ON website_builder_f24_pdf_artifacts(tenant_id, job_id);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f25_flag_exposures (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  flag_key TEXT NOT NULL,
  subject_key TEXT NOT NULL,
  variant TEXT NOT NULL,
  bucket INTEGER NOT NULL,
  rule_matched TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  recorded_at INTEGER NOT NULL,
  UNIQUE(tenant_id, idempotency_key)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f25_exp_tenant_flag ON website_builder_f25_flag_exposures(tenant_id, flag_key);
