-- Batch 12 (R36-F56..R36-F60) Production Schema Migration
-- Issue #3: Brand-Locked Asset & SVG Slot, Design-System Kit Lock, Continuous Build Auto-Healer, Playwright E2E Console Guard, WCAG & Mobile-Responsive Auto-Auditor

CREATE TABLE IF NOT EXISTS website_builder_brand_asset_slot_f56 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_wb_f56_tenant_idem ON website_builder_brand_asset_slot_f56 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f56_tenant_updated ON website_builder_brand_asset_slot_f56 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_design_system_lock_f57 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_wb_f57_tenant_idem ON website_builder_design_system_lock_f57 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f57_tenant_updated ON website_builder_design_system_lock_f57 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_build_auto_healer_f58 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_wb_f58_tenant_idem ON website_builder_build_auto_healer_f58 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f58_tenant_updated ON website_builder_build_auto_healer_f58 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_playwright_guard_f59 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_wb_f59_tenant_idem ON website_builder_playwright_guard_f59 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f59_tenant_updated ON website_builder_playwright_guard_f59 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_wcag_auditor_f60 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_wb_f60_tenant_idem ON website_builder_wcag_auditor_f60 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f60_tenant_updated ON website_builder_wcag_auditor_f60 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f56_asset_renders (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  slot_id TEXT NOT NULL,
  asset_kind TEXT NOT NULL,
  provider TEXT NOT NULL,
  broken_urls_count INTEGER NOT NULL DEFAULT 0,
  degraded_fallback INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL,
  asset_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f56_render_tenant_slot ON website_builder_f56_asset_renders (tenant_id, slot_id, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f57_token_audits (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  kit_id TEXT NOT NULL,
  kit_preset TEXT NOT NULL,
  component_reuse_pct INTEGER NOT NULL,
  hallucinated_props_count INTEGER NOT NULL DEFAULT 0,
  dtcg_violations_count INTEGER NOT NULL DEFAULT 0,
  passed INTEGER NOT NULL DEFAULT 1,
  audit_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f57_audit_tenant_kit ON website_builder_f57_token_audits (tenant_id, kit_id, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f58_heal_runs (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  healer_id TEXT NOT NULL,
  diagnostic_source TEXT NOT NULL,
  attempt_number INTEGER NOT NULL,
  errors_detected INTEGER NOT NULL,
  errors_fixed INTEGER NOT NULL,
  rolled_back INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL,
  heal_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f58_heal_tenant_hlr ON website_builder_f58_heal_runs (tenant_id, healer_id, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f59_e2e_runs (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  guard_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  routes_tested INTEGER NOT NULL,
  console_errors_caught INTEGER NOT NULL DEFAULT 0,
  network_5xx_caught INTEGER NOT NULL DEFAULT 0,
  passed INTEGER NOT NULL DEFAULT 1,
  latency_ms INTEGER NOT NULL,
  run_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f59_e2e_tenant_grd ON website_builder_f59_e2e_runs (tenant_id, guard_id, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f60_wcag_audits (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  auditor_id TEXT NOT NULL,
  viewport_width INTEGER NOT NULL,
  contrast_failures INTEGER NOT NULL DEFAULT 0,
  aria_violations INTEGER NOT NULL DEFAULT 0,
  horizontal_overflow_px INTEGER NOT NULL DEFAULT 0,
  wcag_level TEXT NOT NULL,
  passed INTEGER NOT NULL DEFAULT 1,
  audit_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f60_wcag_tenant_aud ON website_builder_f60_wcag_audits (tenant_id, auditor_id, created_at);
