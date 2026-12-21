-- Batch 8 (R36-F36..R36-F40) Production Schema Migration
-- Part of #2 (R36-F36, R36-F37, R36-F38, R36-F39, R36-F40)

CREATE TABLE IF NOT EXISTS website_builder_regional_shard_directory_f36 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uniq_wb_f36_tenant_idem ON website_builder_regional_shard_directory_f36 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f36_tenant_updated ON website_builder_regional_shard_directory_f36 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_ecosystem_federation_links_f37 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uniq_wb_f37_tenant_idem ON website_builder_ecosystem_federation_links_f37 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f37_tenant_updated ON website_builder_ecosystem_federation_links_f37 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_web_workspace_sessions_f38 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uniq_wb_f38_tenant_idem ON website_builder_web_workspace_sessions_f38 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f38_tenant_updated ON website_builder_web_workspace_sessions_f38 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_desktop_sync_state_f39 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uniq_wb_f39_tenant_idem ON website_builder_desktop_sync_state_f39 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f39_tenant_updated ON website_builder_desktop_sync_state_f39 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_platform_integration_bindings_f40 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uniq_wb_f40_tenant_idem ON website_builder_platform_integration_bindings_f40 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f40_tenant_updated ON website_builder_platform_integration_bindings_f40 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f36_replication_events (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  shard_id TEXT NOT NULL,
  source_region TEXT NOT NULL,
  target_region TEXT NOT NULL,
  lag_ms INTEGER NOT NULL,
  status TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f36_rep_tenant_shard ON website_builder_f36_replication_events(tenant_id, shard_id, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f37_federation_grants (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  link_id TEXT NOT NULL,
  peer_org_id TEXT NOT NULL,
  capability TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  grant_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f37_grants_tenant_link ON website_builder_f37_federation_grants(tenant_id, link_id);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f39_desktop_conflicts (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  entity_path TEXT NOT NULL,
  local_seq INTEGER NOT NULL,
  remote_seq INTEGER NOT NULL,
  resolution TEXT NOT NULL,
  diff_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f39_conf_tenant_dev ON website_builder_f39_desktop_conflicts(tenant_id, device_id);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f40_platform_events (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  binding_id TEXT NOT NULL,
  target_repo TEXT NOT NULL,
  event_type TEXT NOT NULL,
  hop_ms INTEGER NOT NULL,
  degraded INTEGER NOT NULL DEFAULT 0,
  event_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f40_ev_tenant_bind ON website_builder_f40_platform_events(tenant_id, binding_id, created_at);
