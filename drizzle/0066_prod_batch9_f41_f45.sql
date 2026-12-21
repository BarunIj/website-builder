-- Batch 9 (R36-F41..R36-F45): Issue #3 Next-Generation Features

CREATE TABLE IF NOT EXISTS website_builder_local_workspace_engine_f41 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  payload_json TEXT NOT NULL,
  audit_checksum TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, idempotency_key)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f41_tenant_updated ON website_builder_local_workspace_engine_f41 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_hybrid_sandbox_runner_f42 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  payload_json TEXT NOT NULL,
  audit_checksum TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, idempotency_key)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f42_tenant_updated ON website_builder_hybrid_sandbox_runner_f42 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_offline_open_weight_appgen_f43 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  payload_json TEXT NOT NULL,
  audit_checksum TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, idempotency_key)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f43_tenant_updated ON website_builder_offline_open_weight_appgen_f43 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_context_budget_cost_predictor_f44 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  payload_json TEXT NOT NULL,
  audit_checksum TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, idempotency_key)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f44_tenant_updated ON website_builder_context_budget_cost_predictor_f44 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_ast_surgical_patcher_f45 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  payload_json TEXT NOT NULL,
  audit_checksum TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, idempotency_key)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f45_tenant_updated ON website_builder_ast_surgical_patcher_f45 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f41_workspace_entries (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  content_sha256 TEXT NOT NULL,
  permission_scope TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f41_ent_tenant_ws ON website_builder_f41_workspace_entries (tenant_id, workspace_id, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f42_sandbox_runs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  sandbox_id TEXT NOT NULL,
  runtime TEXT NOT NULL,
  fallback_used INTEGER NOT NULL DEFAULT 0,
  startup_ms INTEGER NOT NULL,
  exit_code INTEGER NOT NULL,
  log_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f42_run_tenant_sb ON website_builder_f42_sandbox_runs (tenant_id, sandbox_id, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f43_generation_runs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  prompt_sha256 TEXT NOT NULL,
  output_sha256 TEXT NOT NULL,
  latency_ms INTEGER NOT NULL,
  schema_valid INTEGER NOT NULL DEFAULT 1,
  egress_blocked INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f43_gen_tenant_prof ON website_builder_f43_generation_runs (tenant_id, profile_id, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f44_cost_estimates (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  budget_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  estimated_tokens INTEGER NOT NULL,
  actual_tokens INTEGER NOT NULL,
  estimated_cost_usd TEXT NOT NULL,
  actual_cost_usd TEXT NOT NULL,
  drift_pct TEXT NOT NULL,
  estimate_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f44_est_tenant_bud ON website_builder_f44_cost_estimates (tenant_id, budget_id, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f45_patch_operations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  patcher_id TEXT NOT NULL,
  file_path TEXT NOT NULL,
  match_tier TEXT NOT NULL,
  original_tokens INTEGER NOT NULL,
  patched_tokens INTEGER NOT NULL,
  reduction_pct TEXT NOT NULL,
  diff_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f45_op_tenant_pat ON website_builder_f45_patch_operations (tenant_id, patcher_id, created_at);
