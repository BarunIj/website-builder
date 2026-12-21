# Engineering Incident & Regression Prevention Ledger

This ledger tracks failure classes that must never regress in `website-builder`.

## INC-001: Volatile In-Memory Route Adapters

- **Failure Mode**: Production routes wired to transient in-memory `Map` stores lose state across restarts and bypass schema constraints.
- **Control**: All production routes MUST use Drizzle / `better-sqlite3` repository classes backed by SQL migrations in `drizzle/`.

## INC-002: Spoofable Client Identity Headers

- **Failure Mode**: Trusting client-supplied `x-tenant-id`, `x-actor-id`, `x-actor-roles`, or `x-actor-permissions` headers enables trivial IDOR and privilege escalation.
- **Control**: `src/server/auth/prod_auth_guard.ts` rejects spoofed identity headers fail-closed and derives principal identity strictly from verified API keys or HMAC-SHA256 signed tokens.

## INC-003: Non-Cryptographic Checksums & Hardcoded Secrets

- **Failure Mode**: Using `FNV-1a` or `MD5` for audit checksums or hardcoding signing secrets compromises tamper-evidence.
- **Control**: `scripts/ci/verify-pr-evidence.mjs` scans diffs for forbidden hash algorithms and unverified headers, failing CI immediately.

## INC-004: Master Tracker Auto-Close

- **Failure Mode**: Using `Closes #2` or `Fixes #3` in commit or PR descriptions prematurely closes multi-feature master tracking issues.
- **Control**: Commits and PRs MUST use `Part of #2 (<FEATURE_IDs>)` or `Part of #3 (<FEATURE_IDs>)`. Enforced by `scripts/ci/verify-pr-evidence.mjs`.
