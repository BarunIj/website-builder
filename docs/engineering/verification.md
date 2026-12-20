# Engineering Verification Standard (`website-builder`)

Every pull request and production feature batch in `website-builder` MUST satisfy all four verification layers before merge.

## Mandatory 4-Layer Completion Contract

1. **Layer 1 — Real Persistence**:
   - Normalized Drizzle ORM SQLite schema definitions in `src/db/schema.ts`.
   - Idempotent SQL migrations (`CREATE TABLE IF NOT EXISTS`, composite `(tenant_id, ...)` indexes, optimistic-locking `version` column) in `drizzle/`.
   - Live Drizzle / `better-sqlite3` repository classes. Volatile in-memory `Map` or array adapters are strictly forbidden inside production API routes.

2. **Layer 2 — Complete Domain & Cryptographic Integrity**:
   - Real Node `crypto` primitives only (`SHA-256`, `HMAC-SHA256`, `AES-256-GCM`, `timingSafeEqual`). Non-cryptographic hashes (`FNV-1a`, `MD5`, toy hashes) are rejected by CI.
   - Strict tenant isolation, `Idempotency-Key` deduplication, optimistic concurrency (`expectedVersion` -> `409 Conflict`), per-tenant sliding-window circuit breakers, per-tenant token-bucket rate limiters (`429`), immutable usage ledgers, CloudEvents 1.0 envelopes, and SSE streaming (`text/event-stream`) where specified.

3. **Layer 3 — Fail-Closed Server-Side Auth & Dedicated Routes**:
   - Every route MUST authenticate via `src/server/auth/prod_auth_guard.ts` using real database API key SHA-256 lookups or HMAC-SHA256 Bearer/session tokens validated against environment-configured secrets (`WEBSITE_BUILDER_AUTH_SECRET`).
   - Spoofable identity or role headers (`x-tenant-id`, `x-actor-id`, `x-actor-roles`, `x-actor-permissions`) are strictly rejected with `401`/`403`.
   - One dedicated Zod-validated REST route per feature plus exact roadmap slug alias routes, enforcing `400`, `401`, `403`, `409`, `429`, `200`, `201`, and `Cache-Control: no-store`.

4. **Layer 4 — Mounted Interactive UI & Regression Tests**:
   - Mounted interactive CRUD React page inside `src/router.ts` and `src/pages/` wired via authenticated `fetch()`.
   - Positive and negative regression tests producing a JSON test report with 100% pass rate, 0 failed, and 0 skipped tests.

## Local Gate Commands

```bash
npx oxfmt --check
npx oxlint --deny-warnings <touched-files>
npm run ts:main
npx vitest run --reporter=json --outputFile=/tmp/test-report.json <test-files>
node scripts/ci/verify-pr-evidence.mjs --test-report /tmp/test-report.json
```
