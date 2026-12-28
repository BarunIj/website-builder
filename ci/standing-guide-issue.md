# Standing Engineering Guide — `website-builder`

All contributions to `BarunIj/website-builder` MUST comply with:

1. `docs/engineering/verification.md` (4-layer production standard)
2. `docs/engineering/controls.md` (fail-closed auth, tenant isolation, CI controls)
3. `docs/engineering/incidents.md` (regression prevention ledger)
4. `.github/workflows/website-builder-verification-gate.yml` (Policy + Verification Gate)

Never use `Closes #2` or `Fixes #3` on master roadmap trackers — always use `Part of #2 (...)` or `Part of #3 (...)`.
