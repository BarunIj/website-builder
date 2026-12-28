CREATE TABLE IF NOT EXISTS `prod_api_keys` (
  `key_id` text PRIMARY KEY NOT NULL,
  `key_hash` text NOT NULL UNIQUE,
  `tenant_id` text NOT NULL,
  `actor_id` text NOT NULL,
  `roles_json` text NOT NULL,
  `revoked_at` integer,
  `expires_at` integer,
  `created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_prod_api_keys_tenant` ON `prod_api_keys` (`tenant_id`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `prod_usage_ledger` (
  `id` text PRIMARY KEY NOT NULL,
  `tenant_id` text NOT NULL,
  `actor_id` text NOT NULL,
  `feature_id` text NOT NULL,
  `operation` text NOT NULL,
  `units` integer NOT NULL,
  `latency_ms` integer NOT NULL,
  `status_code` integer NOT NULL,
  `entry_hash` text NOT NULL,
  `created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_prod_usage_ledger_tenant_feature` ON `prod_usage_ledger` (`tenant_id`, `feature_id`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `website_builder_core_f01_state_f01` (
  `id` text PRIMARY KEY NOT NULL,
  `tenant_id` text NOT NULL,
  `idempotency_key` text NOT NULL,
  `status` text NOT NULL,
  `payload_json` text NOT NULL,
  `audit_checksum` text NOT NULL,
  `version` integer DEFAULT 1 NOT NULL,
  `deleted_at` integer,
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `uniq_wb_f01_tenant_idem` ON `website_builder_core_f01_state_f01` (`tenant_id`, `idempotency_key`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_wb_f01_tenant_status` ON `website_builder_core_f01_state_f01` (`tenant_id`, `status`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `website_builder_core_f02_state_f02` (
  `id` text PRIMARY KEY NOT NULL,
  `tenant_id` text NOT NULL,
  `idempotency_key` text NOT NULL,
  `status` text NOT NULL,
  `payload_json` text NOT NULL,
  `audit_checksum` text NOT NULL,
  `version` integer DEFAULT 1 NOT NULL,
  `deleted_at` integer,
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `uniq_wb_f02_tenant_idem` ON `website_builder_core_f02_state_f02` (`tenant_id`, `idempotency_key`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_wb_f02_tenant_status` ON `website_builder_core_f02_state_f02` (`tenant_id`, `status`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `website_builder_core_f03_state_f03` (
  `id` text PRIMARY KEY NOT NULL,
  `tenant_id` text NOT NULL,
  `idempotency_key` text NOT NULL,
  `status` text NOT NULL,
  `payload_json` text NOT NULL,
  `audit_checksum` text NOT NULL,
  `version` integer DEFAULT 1 NOT NULL,
  `deleted_at` integer,
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `uniq_wb_f03_tenant_idem` ON `website_builder_core_f03_state_f03` (`tenant_id`, `idempotency_key`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_wb_f03_tenant_status` ON `website_builder_core_f03_state_f03` (`tenant_id`, `status`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `website_builder_core_f04_state_f04` (
  `id` text PRIMARY KEY NOT NULL,
  `tenant_id` text NOT NULL,
  `idempotency_key` text NOT NULL,
  `status` text NOT NULL,
  `payload_json` text NOT NULL,
  `audit_checksum` text NOT NULL,
  `version` integer DEFAULT 1 NOT NULL,
  `deleted_at` integer,
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `uniq_wb_f04_tenant_idem` ON `website_builder_core_f04_state_f04` (`tenant_id`, `idempotency_key`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_wb_f04_tenant_status` ON `website_builder_core_f04_state_f04` (`tenant_id`, `status`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `website_builder_core_f05_state_f05` (
  `id` text PRIMARY KEY NOT NULL,
  `tenant_id` text NOT NULL,
  `idempotency_key` text NOT NULL,
  `status` text NOT NULL,
  `payload_json` text NOT NULL,
  `audit_checksum` text NOT NULL,
  `version` integer DEFAULT 1 NOT NULL,
  `deleted_at` integer,
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `uniq_wb_f05_tenant_idem` ON `website_builder_core_f05_state_f05` (`tenant_id`, `idempotency_key`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_wb_f05_tenant_status` ON `website_builder_core_f05_state_f05` (`tenant_id`, `status`);
