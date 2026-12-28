-- Batch 10 (R36-F46..R36-F50) Production Schema Migration
-- Issue #3: Smart Repo-Map Pruner, Git Checkpoint Time-Travel, Speculative UI Racing, PGlite Schema Migrator, Auth/RBAC/Stripe Scaffold Pack

CREATE TABLE IF NOT EXISTS website_builder_smart_repo_map_pruner_f46 (
  id TEXT PRIMARY KEY NOT NULL,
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_wb_f46_tenant_idem ON website_builder_smart_repo_map_pruner_f46 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f46_tenant_updated ON website_builder_smart_repo_map_pruner_f46 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_git_checkpoint_timetravel_f47 (
  id TEXT PRIMARY KEY NOT NULL,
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_wb_f47_tenant_idem ON website_builder_git_checkpoint_timetravel_f47 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f47_tenant_updated ON website_builder_git_checkpoint_timetravel_f47 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_speculative_ui_racing_f48 (
  id TEXT PRIMARY KEY NOT NULL,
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_wb_f48_tenant_idem ON website_builder_speculative_ui_racing_f48 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f48_tenant_updated ON website_builder_speculative_ui_racing_f48 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_pglite_schema_migrator_f49 (
  id TEXT PRIMARY KEY NOT NULL,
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_wb_f49_tenant_idem ON website_builder_pglite_schema_migrator_f49 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f49_tenant_updated ON website_builder_pglite_schema_migrator_f49 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_auth_rbac_stripe_scaffold_f50 (
  id TEXT PRIMARY KEY NOT NULL,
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_wb_f50_tenant_idem ON website_builder_auth_rbac_stripe_scaffold_f50 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f50_tenant_updated ON website_builder_auth_rbac_stripe_scaffold_f50 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f46_context_packs (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  repo_map_id TEXT NOT NULL,
  query_text TEXT NOT NULL,
  total_files INTEGER NOT NULL,
  selected_files INTEGER NOT NULL,
  token_budget INTEGER NOT NULL,
  used_tokens INTEGER NOT NULL,
  fallback_used INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL,
  pack_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f46_pack_tenant_map ON website_builder_f46_context_packs (tenant_id, repo_map_id, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f47_checkpoint_snapshots (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  timeline_id TEXT NOT NULL,
  parent_snapshot_id TEXT,
  shadow_ref TEXT NOT NULL,
  label TEXT NOT NULL,
  file_count INTEGER NOT NULL,
  raw_bytes INTEGER NOT NULL,
  delta_bytes INTEGER NOT NULL,
  tree_sha256 TEXT NOT NULL,
  restore_latency_ms INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f47_snap_tenant_tl ON website_builder_f47_checkpoint_snapshots (tenant_id, timeline_id, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f48_variant_races (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  racer_id TEXT NOT NULL,
  prompt_sha256 TEXT NOT NULL,
  variant_count INTEGER NOT NULL,
  winner_model TEXT NOT NULL,
  winner_score INTEGER NOT NULL,
  draft_mode_used INTEGER NOT NULL DEFAULT 1,
  latency_ms INTEGER NOT NULL,
  race_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f48_race_tenant_racer ON website_builder_f48_variant_races (tenant_id, racer_id, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f49_schema_migrations (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  designer_id TEXT NOT NULL,
  migration_name TEXT NOT NULL,
  destructive_blocked INTEGER NOT NULL DEFAULT 0,
  backup_dump_sha256 TEXT NOT NULL,
  sql_sha256 TEXT NOT NULL,
  applied INTEGER NOT NULL DEFAULT 1,
  latency_ms INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f49_mig_tenant_des ON website_builder_f49_schema_migrations (tenant_id, designer_id, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f50_scaffold_runs (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  pack_id TEXT NOT NULL,
  auth_provider TEXT NOT NULL,
  billing_provider TEXT NOT NULL,
  files_generated INTEGER NOT NULL,
  owasp_checks_passed INTEGER NOT NULL,
  webhook_verified INTEGER NOT NULL DEFAULT 1,
  latency_ms INTEGER NOT NULL,
  manifest_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f50_run_tenant_pack ON website_builder_f50_scaffold_runs (tenant_id, pack_id, created_at);
