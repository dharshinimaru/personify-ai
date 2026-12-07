#!/usr/bin/env bash
# Publish personify-ai 0.1.0. Run this yourself; nothing here has been run for you.
# Before you run it: finish README.md (see RELEASE-REPORT.md), then `npm run typecheck && npm test && npm run build`.
set -euo pipefail
cd "$(dirname "$0")"

# 1. Log in to npm (interactive; uses your npm account).
npm login

# 2. Check what will be shipped (dist, README.md, LICENSE, package.json only).
npm pack --dry-run

# 3. Publish the package. The name is scoped to nobody, so it must be public.
npm publish --access public

# 4. Create the public GitHub repo and push this history.
#    The commit author is set per-repo in .git/config; check `git log` first and change it if you want.
gh repo create dharshinimaru/personify-ai --public --source . --push
