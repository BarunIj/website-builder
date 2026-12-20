#!/usr/bin/env bash
set -euo pipefail
REPO="${1:-BarunIj/website-builder}"
gh api -X POST "repos/${REPO}/rulesets" --input ci/main-rules.json
echo "Applied main branch ruleset to ${REPO}."
