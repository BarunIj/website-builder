CREATE TABLE IF NOT EXISTS website_builder_f20_stripe_receipts (
  event_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  object_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  status TEXT NOT NULL,
  quota INTEGER NOT NULL,
  priority INTEGER NOT NULL,
  checksum TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_stripe_receipt_latest ON website_builder_f20_stripe_receipts(tenant_id,customer_id,occurred_at DESC,priority DESC,event_id DESC);
