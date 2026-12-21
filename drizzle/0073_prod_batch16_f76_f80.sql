-- Batch 16 (R36-F76..R36-F80): Screenshot Clone, Expo Mobile Export, Org Pattern Memory, Model License Audit & Autonomous NL Execution
-- Part of #3

CREATE TABLE IF NOT EXISTS website_builder_screenshot_clone_f76 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  payload_json TEXT NOT NULL,
  audit_checksum TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS uq_wb_f76_tenant_idem
  ON website_builder_screenshot_clone_f76 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f76_tenant_updated
  ON website_builder_screenshot_clone_f76 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_expo_mobile_export_f77 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  payload_json TEXT NOT NULL,
  audit_checksum TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS uq_wb_f77_tenant_idem
  ON website_builder_expo_mobile_export_f77 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f77_tenant_updated
  ON website_builder_expo_mobile_export_f77 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_org_pattern_memory_f78 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  payload_json TEXT NOT NULL,
  audit_checksum TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS uq_wb_f78_tenant_idem
  ON website_builder_org_pattern_memory_f78 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f78_tenant_updated
  ON website_builder_org_pattern_memory_f78 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_model_license_audit_f79 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  payload_json TEXT NOT NULL,
  audit_checksum TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS uq_wb_f79_tenant_idem
  ON website_builder_model_license_audit_f79 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f79_tenant_updated
  ON website_builder_model_license_audit_f79 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_autonomous_nl_exec_f80 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  payload_json TEXT NOT NULL,
  audit_checksum TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS uq_wb_f80_tenant_idem
  ON website_builder_autonomous_nl_exec_f80 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f80_tenant_updated
  ON website_builder_autonomous_nl_exec_f80 (tenant_id, updated_at);
--> statement-breakpoint
-- Immutable Domain Ledger Tables (Batch 16)

CREATE TABLE IF NOT EXISTS website_builder_f76_clone_runs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  config_id TEXT NOT NULL,
  source_kind TEXT NOT NULL,
  ssim_score REAL NOT NULL,
  flex_grid_normalized INTEGER NOT NULL DEFAULT 1,
  ast_nodes_emitted INTEGER NOT NULL,
  output_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f76_runs_tenant_cfg
  ON website_builder_f76_clone_runs (tenant_id, config_id, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f77_expo_exports (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  config_id TEXT NOT NULL,
  expo_sdk_version TEXT NOT NULL,
  screens_exported INTEGER NOT NULL,
  blocked_native_modules INTEGER NOT NULL DEFAULT 0,
  qr_preview_latency_ms INTEGER NOT NULL,
  bundle_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f77_exp_tenant_cfg
  ON website_builder_f77_expo_exports (tenant_id, config_id, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f78_memory_entries (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  memory_id TEXT NOT NULL,
  pattern_key TEXT NOT NULL,
  build_pass_delta_pct REAL NOT NULL,
  deprecated INTEGER NOT NULL DEFAULT 0,
  quarter_tag TEXT NOT NULL,
  entry_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f78_mem_tenant_id
  ON website_builder_f78_memory_entries (tenant_id, memory_id, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f79_license_audits (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  registry_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  weight_license TEXT NOT NULL,
  verdict TEXT NOT NULL,
  quarantined INTEGER NOT NULL DEFAULT 0,
  estimated_build_usd REAL NOT NULL DEFAULT 0,
  audit_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f79_aud_tenant_reg
  ON website_builder_f79_license_audits (tenant_id, registry_id, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f80_execution_runs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  pipeline_id TEXT NOT NULL,
  mcp_tool TEXT NOT NULL,
  hitl_approved INTEGER NOT NULL DEFAULT 0,
  green_build INTEGER NOT NULL DEFAULT 1,
  estimated_llm_usd REAL NOT NULL DEFAULT 0,
  rollback_ref TEXT NOT NULL,
  run_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f80_exec_tenant_pipe
  ON website_builder_f80_execution_runs (tenant_id, pipeline_id, created_at);
