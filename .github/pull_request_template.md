## Summary

<!-- Describe the change and reference the master tracker using: Part of #2 (R36-FXX) or Part of #3 (R36-FXX). NEVER use Closes/Fixes/Resolves on master tracker issues #2 or #3. -->

## Linked Issues

- Part of #

## 4-Layer Production Verification Checklist

- [ ] Layer 1: Normalized Drizzle schema + idempotent SQL migration (`CREATE TABLE IF NOT EXISTS`) + live DB repository (no in-memory Map adapters in production routes)
- [ ] Layer 2: Real Node `crypto` (`SHA-256`/`HMAC-SHA256`/`AES-256-GCM`/`timingSafeEqual`), tenant isolation, idempotency, optimistic locking (`409`), rate limiting (`429`), and circuit breaker fallback
- [ ] Layer 3: Centralized fail-closed auth (`prod_auth_guard.ts`, zero spoofable identity headers, `Cache-Control: no-store`) + dedicated Zod-validated routes and roadmap slug aliases
- [ ] Layer 4: Mounted interactive CRUD UI wired via authenticated `fetch()` + positive and negative regression tests

## Negative-Case Proof

<!-- Document the exact negative test cases verified (e.g., 401 unauthenticated, 401 spoofed header, 403 cross-tenant IDOR, 403 forbidden role, 400 invalid payload, 409 version conflict, 429 rate limit). -->

## Verification Evidence

- [ ] `npx oxfmt --check` passed (0 issues)
- [ ] `npx oxlint --deny-warnings` passed (0 errors, 0 warnings)
- [ ] `npm run ts:main` passed (0 errors)
- [ ] Test suite passed with JSON report (0 failed, 0 skipped) validated by `scripts/ci/verify-pr-evidence.mjs`
