-- Batch 15 (R36-F71..R36-F75): Observability, Security SAST/DLP, SBOM Supply-Chain, ReBAC Governance & App-Builder MCP Server
-- Part of #3

CREATE TABLE IF NOT EXISTS website_builder_flags_telemetry_f71 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_wb_f71_tenant_idem
  ON website_builder_flags_telemetry_f71 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f71_tenant_updated
  ON website_builder_flags_telemetry_f71 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_dlp_sast_gate_f72 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_wb_f72_tenant_idem
  ON website_builder_dlp_sast_gate_f72 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f72_tenant_updated
  ON website_builder_dlp_sast_gate_f72 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_sbom_auditor_f73 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_wb_f73_tenant_idem
  ON website_builder_sbom_auditor_f73 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f73_tenant_updated
  ON website_builder_sbom_auditor_f73 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_rebac_templates_f74 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_wb_f74_tenant_idem
  ON website_builder_rebac_templates_f74 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f74_tenant_updated
  ON website_builder_rebac_templates_f74 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_app_builder_mcp_f75 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_wb_f75_tenant_idem
  ON website_builder_app_builder_mcp_f75 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f75_tenant_updated
  ON website_builder_app_builder_mcp_f75 (tenant_id, updated_at);
--> statement-breakpoint
-- Immutable Domain Ledger Tables (Batch 15)

CREATE TABLE IF NOT EXISTS website_builder_f71_telemetry_injections (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  config_id TEXT NOT NULL,
  sdk_target TEXT NOT NULL,
  noop_fallback INTEGER NOT NULL DEFAULT 0,
  files_instrumented INTEGER NOT NULL,
  privacy_beacons_enabled INTEGER NOT NULL DEFAULT 1,
  injection_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f71_inj_tenant_cfg
  ON website_builder_f71_telemetry_injections (tenant_id, config_id, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f72_sast_scans (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  gate_id TEXT NOT NULL,
  scan_stage TEXT NOT NULL,
  critical_count INTEGER NOT NULL DEFAULT 0,
  high_count INTEGER NOT NULL DEFAULT 0,
  waived_count INTEGER NOT NULL DEFAULT 0,
  blocked INTEGER NOT NULL DEFAULT 0,
  scan_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f72_scan_tenant_gate
  ON website_builder_f72_sast_scans (tenant_id, gate_id, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f73_sbom_reports (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  auditor_id TEXT NOT NULL,
  package_count INTEGER NOT NULL,
  critical_cves INTEGER NOT NULL DEFAULT 0,
  banned_licenses INTEGER NOT NULL DEFAULT 0,
  hallucinated_packages INTEGER NOT NULL DEFAULT 0,
  passed INTEGER NOT NULL DEFAULT 1,
  sbom_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f73_sbom_tenant_aud
  ON website_builder_f73_sbom_reports (tenant_id, auditor_id, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f74_governance_checks (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  template_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  locked_shell_intact INTEGER NOT NULL DEFAULT 1,
  bypass_attempted INTEGER NOT NULL DEFAULT 0,
  allowed INTEGER NOT NULL DEFAULT 1,
  shell_hash_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f74_gov_tenant_tpl
  ON website_builder_f74_governance_checks (tenant_id, template_id, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f75_mcp_invocations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  server_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  active_sandboxes INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL,
  succeeded INTEGER NOT NULL DEFAULT 1,
  result_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f75_mcp_tenant_srv
  ON website_builder_f75_mcp_invocations (tenant_id, server_id, created_at);
