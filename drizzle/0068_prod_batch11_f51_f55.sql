-- Batch 11 (R36-F51..R36-F55) Production Schema Migration
-- Issue #3: Live API Debugger, Env Secret Vault Guard, MCP Connector Wizard, R05 Webstudio Island Bridge, Visual DOM Inspector

CREATE TABLE IF NOT EXISTS website_builder_api_webhook_debugger_f51 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_wb_f51_tenant_idem ON website_builder_api_webhook_debugger_f51 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f51_tenant_updated ON website_builder_api_webhook_debugger_f51 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_env_secret_vault_guard_f52 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_wb_f52_tenant_idem ON website_builder_env_secret_vault_guard_f52 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f52_tenant_updated ON website_builder_env_secret_vault_guard_f52 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_mcp_connector_wizard_f53 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_wb_f53_tenant_idem ON website_builder_mcp_connector_wizard_f53 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f53_tenant_updated ON website_builder_mcp_connector_wizard_f53 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_webstudio_island_bridge_f54 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_wb_f54_tenant_idem ON website_builder_webstudio_island_bridge_f54 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f54_tenant_updated ON website_builder_webstudio_island_bridge_f54 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_visual_dom_inspector_f55 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_wb_f55_tenant_idem ON website_builder_visual_dom_inspector_f55 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f55_tenant_updated ON website_builder_visual_dom_inspector_f55 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f51_trace_events (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  debugger_id TEXT NOT NULL,
  method TEXT NOT NULL,
  route_path TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  secrets_masked INTEGER NOT NULL DEFAULT 0,
  autofix_suggested INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL,
  trace_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f51_trace_tenant_dbg ON website_builder_f51_trace_events (tenant_id, debugger_id, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f52_secret_scans (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  vault_id TEXT NOT NULL,
  files_scanned INTEGER NOT NULL,
  leaks_detected INTEGER NOT NULL DEFAULT 0,
  missing_env_keys INTEGER NOT NULL DEFAULT 0,
  blocked INTEGER NOT NULL DEFAULT 0,
  scan_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f52_scan_tenant_vlt ON website_builder_f52_secret_scans (tenant_id, vault_id, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f53_connector_hooks (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  wizard_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  proxy_wrapped INTEGER NOT NULL DEFAULT 0,
  operations_count INTEGER NOT NULL,
  latency_ms INTEGER NOT NULL,
  hook_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f53_hook_tenant_wiz ON website_builder_f53_connector_hooks (tenant_id, wizard_id, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f54_island_syncs (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  bridge_id TEXT NOT NULL,
  component_name TEXT NOT NULL,
  direction TEXT NOT NULL,
  prop_parity_pct INTEGER NOT NULL,
  scoped_layer_applied INTEGER NOT NULL DEFAULT 1,
  manifest_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f54_sync_tenant_br ON website_builder_f54_island_syncs (tenant_id, bridge_id, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f55_style_overrides (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  inspector_id TEXT NOT NULL,
  file_path TEXT NOT NULL,
  element_selector TEXT NOT NULL,
  llm_tokens_used INTEGER NOT NULL DEFAULT 0,
  classes_patched INTEGER NOT NULL,
  patch_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f55_ovr_tenant_ins ON website_builder_f55_style_overrides (tenant_id, inspector_id, created_at);
