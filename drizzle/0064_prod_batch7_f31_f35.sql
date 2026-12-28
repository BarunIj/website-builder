-- Batch 7 (R36-F31..R36-F35) Production Schema Migration
-- Part of #2 (R36-F31, R36-F32, R36-F33, R36-F34, R36-F35)

CREATE TABLE IF NOT EXISTS website_builder_deployment_release_meta_f31 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uniq_wb_f31_tenant_idem ON website_builder_deployment_release_meta_f31 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f31_tenant_updated ON website_builder_deployment_release_meta_f31 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_installed_extensions_f32 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uniq_wb_f32_tenant_idem ON website_builder_installed_extensions_f32 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f32_tenant_updated ON website_builder_installed_extensions_f32 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_i18n_override_bundles_f33 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uniq_wb_f33_tenant_idem ON website_builder_i18n_override_bundles_f33 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f33_tenant_updated ON website_builder_i18n_override_bundles_f33 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_mobile_sync_cursors_f34 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uniq_wb_f34_tenant_idem ON website_builder_mobile_sync_cursors_f34 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f34_tenant_updated ON website_builder_mobile_sync_cursors_f34 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_autonomous_agent_runs_f35 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uniq_wb_f35_tenant_idem ON website_builder_autonomous_agent_runs_f35 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f35_tenant_updated ON website_builder_autonomous_agent_runs_f35 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f32_plugin_invocations (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  plugin_id TEXT NOT NULL,
  hook_name TEXT NOT NULL,
  capability_used TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  status TEXT NOT NULL,
  output_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f32_inv_tenant_plugin ON website_builder_f32_plugin_invocations(tenant_id, plugin_id, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f33_locale_entries (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  bundle_id TEXT NOT NULL,
  locale TEXT NOT NULL,
  message_key TEXT NOT NULL,
  message_value TEXT NOT NULL,
  direction TEXT NOT NULL,
  compliance_tag TEXT,
  updated_at INTEGER NOT NULL,
  UNIQUE(tenant_id, bundle_id, locale, message_key)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f33_entries_tenant_bundle_loc ON website_builder_f33_locale_entries(tenant_id, bundle_id, locale);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f34_offline_mutations (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  cursor_id TEXT NOT NULL,
  client_seq INTEGER NOT NULL,
  operation TEXT NOT NULL,
  entity_path TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  sync_status TEXT NOT NULL,
  checksum_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f34_mut_tenant_cursor ON website_builder_f34_offline_mutations(tenant_id, cursor_id, client_seq);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f35_agent_steps (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  step_num INTEGER NOT NULL,
  phase TEXT NOT NULL,
  action_name TEXT NOT NULL,
  observation_json TEXT NOT NULL,
  reward_bps INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  step_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(tenant_id, run_id, step_num)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f35_steps_tenant_run ON website_builder_f35_agent_steps(tenant_id, run_id, step_num);
