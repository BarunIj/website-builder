-- Batch 14 (R36-F66..R36-F70) Production Schema Migration
-- Issue #3: One-Click GitHub PR Sync, App-to-R11 Swarm Escalation, Multi-Target Sovereign Deployer, Custom Domain/SSL/Edge-Cache Wiring, Self-Hosted Docker & Kubernetes Export Bundle

CREATE TABLE IF NOT EXISTS website_builder_github_pr_sync_f66 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_wb_f66_tenant_idem ON website_builder_github_pr_sync_f66 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f66_tenant_updated ON website_builder_github_pr_sync_f66 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_swarm_escalation_f67 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_wb_f67_tenant_idem ON website_builder_swarm_escalation_f67 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f67_tenant_updated ON website_builder_swarm_escalation_f67 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_sovereign_deployer_f68 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_wb_f68_tenant_idem ON website_builder_sovereign_deployer_f68 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f68_tenant_updated ON website_builder_sovereign_deployer_f68 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_custom_domain_f69 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_wb_f69_tenant_idem ON website_builder_custom_domain_f69 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f69_tenant_updated ON website_builder_custom_domain_f69 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_docker_k8s_export_f70 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_wb_f70_tenant_idem ON website_builder_docker_k8s_export_f70 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f70_tenant_updated ON website_builder_docker_k8s_export_f70 (tenant_id, updated_at);
--> statement-breakpoint
-- Immutable ledger tables

CREATE TABLE IF NOT EXISTS website_builder_f66_pr_sync_runs (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  sync_id TEXT NOT NULL,
  branch_name TEXT NOT NULL,
  files_changed INTEGER NOT NULL,
  rebase_mode TEXT NOT NULL,
  clean_diff INTEGER NOT NULL DEFAULT 1,
  diff_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f66_pr_tenant_sync ON website_builder_f66_pr_sync_runs (tenant_id, sync_id, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f67_escalation_handoffs (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  escalation_id TEXT NOT NULL,
  target_swarm TEXT NOT NULL,
  prd_included INTEGER NOT NULL DEFAULT 1,
  ast_map_included INTEGER NOT NULL DEFAULT 1,
  latency_ms INTEGER NOT NULL,
  bundle_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f67_esc_tenant_esc ON website_builder_f67_escalation_handoffs (tenant_id, escalation_id, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f68_deploy_runs (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  deployer_id TEXT NOT NULL,
  target_platform TEXT NOT NULL,
  preflight_passed INTEGER NOT NULL DEFAULT 1,
  missing_env_count INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL,
  deploy_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f68_dep_tenant_dep ON website_builder_f68_deploy_runs (tenant_id, deployer_id, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f69_domain_verifications (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  domain_id TEXT NOT NULL,
  hostname TEXT NOT NULL,
  dns_verified INTEGER NOT NULL DEFAULT 0,
  tls_version TEXT NOT NULL,
  edge_cache_enabled INTEGER NOT NULL DEFAULT 1,
  verify_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f69_dom_tenant_dom ON website_builder_f69_domain_verifications (tenant_id, domain_id, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f70_export_bundles (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  export_id TEXT NOT NULL,
  base_image TEXT NOT NULL,
  helm_included INTEGER NOT NULL DEFAULT 1,
  sbom_included INTEGER NOT NULL DEFAULT 1,
  vendor_phone_home INTEGER NOT NULL DEFAULT 0,
  bundle_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f70_exp_tenant_exp ON website_builder_f70_export_bundles (tenant_id, export_id, created_at);
