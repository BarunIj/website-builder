-- Batch 4 (R36-F16..R36-F20) Production Schema Migration

CREATE TABLE IF NOT EXISTS website_builder_api_key_grants_f16 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uniq_wb_f16_tenant_idem ON website_builder_api_key_grants_f16 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f16_tenant_updated ON website_builder_api_key_grants_f16 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_storage_partition_catalog_f17 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uniq_wb_f17_tenant_idem ON website_builder_storage_partition_catalog_f17 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f17_tenant_updated ON website_builder_storage_partition_catalog_f17 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_security_audit_ledger_f18 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uniq_wb_f18_tenant_idem ON website_builder_security_audit_ledger_f18 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f18_tenant_updated ON website_builder_security_audit_ledger_f18 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_onboarding_progress_f19 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uniq_wb_f19_tenant_idem ON website_builder_onboarding_progress_f19 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f19_tenant_updated ON website_builder_onboarding_progress_f19 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_billing_entitlements_f20 (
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
CREATE UNIQUE INDEX IF NOT EXISTS uniq_wb_f20_tenant_idem ON website_builder_billing_entitlements_f20 (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f20_tenant_updated ON website_builder_billing_entitlements_f20 (tenant_id, updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f17_backup_snapshots (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  partition_name TEXT NOT NULL,
  shard_index INTEGER NOT NULL,
  bucket_range TEXT NOT NULL,
  storage_uri TEXT NOT NULL,
  manifest_sha256 TEXT NOT NULL,
  row_count INTEGER NOT NULL,
  size_bytes INTEGER NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f17_snap_tenant_part ON website_builder_f17_backup_snapshots (tenant_id, partition_name);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f18_vault_envelopes (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  vault_key_id TEXT NOT NULL,
  algorithm TEXT NOT NULL,
  iv_base64 TEXT NOT NULL,
  auth_tag_base64 TEXT NOT NULL,
  ciphertext_base64 TEXT NOT NULL,
  aad_sha256 TEXT NOT NULL,
  key_version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f18_vault_tenant_key ON website_builder_f18_vault_envelopes (tenant_id, vault_key_id);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS website_builder_f20_usage_meters (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  metric_name TEXT NOT NULL,
  window_key TEXT NOT NULL,
  quantity INTEGER NOT NULL,
  unit_price_micros INTEGER NOT NULL,
  idempotency_key TEXT NOT NULL,
  recorded_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS uniq_wb_f20_meter_idem ON website_builder_f20_usage_meters (tenant_id, idempotency_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wb_f20_meter_tenant_window ON website_builder_f20_usage_meters (tenant_id, metric_name, window_key);
