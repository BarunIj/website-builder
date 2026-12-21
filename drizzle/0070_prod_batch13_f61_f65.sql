-- Batch 13 (R36-F61..R36-F65) Production Schema Migration
-- Issue #3: Synthetic Seed Data Generator, Prompt-to-PRD Spec Planner, Multiplayer CRDT Co-Building, NL Database Admin Drawer, Ephemeral Encrypted Preview Links

CREATE TABLE IF NOT EXISTS website_builder_seed_generator_f61 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_wb_f61_tenant_idem ON website_builder_seed_generator_f61 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f61_tenant_updated ON website_builder_seed_generator_f61 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_prd_planner_f62 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_wb_f62_tenant_idem ON website_builder_prd_planner_f62 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f62_tenant_updated ON website_builder_prd_planner_f62 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_crdt_cobuild_f63 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_wb_f63_tenant_idem ON website_builder_crdt_cobuild_f63 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f63_tenant_updated ON website_builder_crdt_cobuild_f63 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_nl_db_admin_f64 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_wb_f64_tenant_idem ON website_builder_nl_db_admin_f64 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f64_tenant_updated ON website_builder_nl_db_admin_f64 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_preview_link_f65 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_wb_f65_tenant_idem ON website_builder_preview_link_f65 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f65_tenant_updated ON website_builder_preview_link_f65 (tenant_id, updated_at);
--> statement-breakpoint
-- Immutable ledger tables

CREATE TABLE IF NOT EXISTS website_builder_f61_seed_runs (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  generator_id TEXT NOT NULL,
  target_table TEXT NOT NULL,
  rows_generated INTEGER NOT NULL,
  schema_introspected INTEGER NOT NULL DEFAULT 0,
  pii_detected_count INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL,
  seed_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f61_seed_tenant_gen ON website_builder_f61_seed_runs (tenant_id, generator_id, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f62_prd_revisions (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  planner_id TEXT NOT NULL,
  node_count INTEGER NOT NULL,
  edge_count INTEGER NOT NULL,
  build_now_triggered INTEGER NOT NULL DEFAULT 0,
  markdown_bytes INTEGER NOT NULL,
  spec_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f62_prd_tenant_pln ON website_builder_f62_prd_revisions (tenant_id, planner_id, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f63_crdt_ops (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  op_type TEXT NOT NULL,
  turn_lock_state TEXT NOT NULL,
  clock_tick INTEGER NOT NULL,
  latency_ms INTEGER NOT NULL,
  state_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f63_crdt_tenant_ses ON website_builder_f63_crdt_ops (tenant_id, session_id, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f64_admin_queries (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  drawer_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  target_table TEXT NOT NULL,
  operation TEXT NOT NULL,
  rows_affected INTEGER NOT NULL DEFAULT 0,
  parameterized INTEGER NOT NULL DEFAULT 1,
  latency_ms INTEGER NOT NULL,
  query_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f64_adm_tenant_drw ON website_builder_f64_admin_queries (tenant_id, drawer_id, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f65_preview_accesses (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  link_id TEXT NOT NULL,
  access_mode TEXT NOT NULL,
  allowed INTEGER NOT NULL DEFAULT 1,
  reason TEXT NOT NULL,
  token_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f65_prv_tenant_lnk ON website_builder_f65_preview_accesses (tenant_id, link_id, created_at);
