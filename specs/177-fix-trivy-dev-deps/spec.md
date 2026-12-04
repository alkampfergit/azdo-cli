# Spec 177: Fix failing Trivy scan (issue #176)

## Problem
The scheduled Security scan failed on `package-lock.json` (dev dependencies).

## Requirements
- FR-1: `cross-spawn` is >= 7.1.0 (CVE-2026-137199).
- FR-2: `vite` is >= 8.3.3 (CVE-2026-112942).
- FR-3: The `LGPL-3.0-only` license finding on `eslint-plugin-sonarjs` and
  `@sonarsource/analyzer-commons-configurations` is accepted in `.trivyignore`
  with a reason: both are dev-only and not shipped.
- FR-4: No runtime or CLI behaviour changes.

## Plan / Tasks
1. `npm update cross-spawn vite`, regenerate the lockfile.
2. Add the license acceptance to `.trivyignore`.
3. Run `npm test && npm run lint`.
