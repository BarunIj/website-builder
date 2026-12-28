CREATE TABLE IF NOT EXISTS `website_builder_core_f06_state_f06` (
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
CREATE UNIQUE INDEX IF NOT EXISTS `uniq_wb_f06_tenant_idem` ON `website_builder_core_f06_state_f06` (`tenant_id`, `idempotency_key`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_wb_f06_tenant_status` ON `website_builder_core_f06_state_f06` (`tenant_id`, `status`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `website_builder_core_f07_state_f07` (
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
CREATE UNIQUE INDEX IF NOT EXISTS `uniq_wb_f07_tenant_idem` ON `website_builder_core_f07_state_f07` (`tenant_id`, `idempotency_key`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_wb_f07_tenant_status` ON `website_builder_core_f07_state_f07` (`tenant_id`, `status`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `website_builder_core_f08_state_f08` (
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
CREATE UNIQUE INDEX IF NOT EXISTS `uniq_wb_f08_tenant_idem` ON `website_builder_core_f08_state_f08` (`tenant_id`, `idempotency_key`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_wb_f08_tenant_status` ON `website_builder_core_f08_state_f08` (`tenant_id`, `status`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `website_builder_reliability_incidents_f09` (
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
CREATE UNIQUE INDEX IF NOT EXISTS `uniq_wb_f09_tenant_idem` ON `website_builder_reliability_incidents_f09` (`tenant_id`, `idempotency_key`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_wb_f09_tenant_status` ON `website_builder_reliability_incidents_f09` (`tenant_id`, `status`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `website_builder_ai_routing_traces_f10` (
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
CREATE UNIQUE INDEX IF NOT EXISTS `uniq_wb_f10_tenant_idem` ON `website_builder_ai_routing_traces_f10` (`tenant_id`, `idempotency_key`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_wb_f10_tenant_status` ON `website_builder_ai_routing_traces_f10` (`tenant_id`, `status`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `website_builder_f07_durable_queue` (
  `id` text PRIMARY KEY NOT NULL,
  `tenant_id` text NOT NULL,
  `deployment_id` text NOT NULL,
  `target_key` text NOT NULL,
  `payload_json` text NOT NULL,
  `status` text NOT NULL,
  `attempts` integer DEFAULT 0 NOT NULL,
  `max_retries` integer DEFAULT 3 NOT NULL,
  `next_attempt_at` integer NOT NULL,
  `last_error` text,
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_wb_f07_queue_tenant_status_due` ON `website_builder_f07_durable_queue` (`tenant_id`, `status`, `next_attempt_at`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `website_builder_f09_rebac_tuples` (
  `id` text PRIMARY KEY NOT NULL,
  `tenant_id` text NOT NULL,
  `subject` text NOT NULL,
  `relation` text NOT NULL,
  `object_type` text NOT NULL,
  `object_id` text NOT NULL,
  `created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `uniq_wb_f09_tuple` ON `website_builder_f09_rebac_tuples` (`tenant_id`, `subject`, `relation`, `object_type`, `object_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_wb_f09_tuple_tenant_obj` ON `website_builder_f09_rebac_tuples` (`tenant_id`, `object_type`, `object_id`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `website_builder_f09_outbox` (
  `id` text PRIMARY KEY NOT NULL,
  `tenant_id` text NOT NULL,
  `event_type` text NOT NULL,
  `payload_json` text NOT NULL,
  `status` text NOT NULL,
  `attempts` integer DEFAULT 0 NOT NULL,
  `receipt_hash` text,
  `dispatched_at` integer,
  `created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_wb_f09_outbox_tenant_status` ON `website_builder_f09_outbox` (`tenant_id`, `status`);
