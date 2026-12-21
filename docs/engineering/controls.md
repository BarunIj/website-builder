# Security, Governance & CI Controls

| Control ID     | Scope                     | Enforcement Mechanism                                           | Fail-Closed Behavior                                                                                   |
| -------------- | ------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `CTRL-AUTH-01` | API Authentication        | `src/server/auth/prod_auth_guard.ts`                            | Rejects missing/invalid credentials with `401 UNAUTHENTICATED` and `Cache-Control: no-store`.          |
| `CTRL-AUTH-02` | Header Anti-Spoofing      | `src/server/auth/prod_auth_guard.ts` + `verify-pr-evidence.mjs` | Rejects `x-tenant-id`, `x-actor-id`, `x-actor-roles`, `x-actor-permissions` headers.                   |
| `CTRL-AUTH-03` | Tenant Isolation & RBAC   | `src/server/auth/prod_auth_guard.ts`                            | Rejects cross-tenant access (`403 TENANT_MISMATCH`) and insufficient roles (`403 FORBIDDEN_ROLE`).     |
| `CTRL-CI-01`   | PR Evidence & Diff Policy | `.github/workflows/website-builder-verification-gate.yml`       | Blocks merge on missing PR checklist, skipped tests, `continue-on-error: true`, or forbidden patterns. |
| `CTRL-CI-02`   | Test Report Integrity     | `scripts/ci/verify-pr-evidence.mjs --test-report`               | Blocks merge if JSON report is missing, empty, has >0 failures, or >0 skipped tests.                   |
| `CTRL-GIT-01`  | Branch Protection         | `ci/main-rules.json` & `ci/protect-main.sh`                     | Requires `Website Builder Policy` and `Website Builder Verification Gate` status checks on `main`.     |
