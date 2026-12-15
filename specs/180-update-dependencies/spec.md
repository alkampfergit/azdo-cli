# Spec 180: Update all dependencies (issue #180)

## Problem
`npm outdated` on `develop` listed 14 packages behind their latest release,
8 of them by a major version. `npm audit` also reported 4 moderate advisories
in the `node-html-markdown` → `node-html-parser` → `css-select` → `css-what`
chain.

## Requirements
- FR-1: Every dependency is on its latest release, unless a newer major breaks
  the build or the tool chain. A blocked package is moved to the newest
  version that works, and the reason is recorded here.
- FR-2: `npm test && npm run lint` pass, and `npm run sonar:local -- --all`
  reports nothing beyond the known `auth.ts:93` extra (docs/sonar-local.md).
- FR-3: `npm audit` reports no vulnerabilities.
- FR-4: No CLI behaviour or output changes. The minimum Node.js version goes
  up to 22.12 (commander 15, vitest 5 and tsup 9 require it). `package.json`
  declares it in `engines`.

## Result
| Package | From | To |
|---|---|---|
| `@napi-rs/keyring` | 1.3.0 | 2.1.3 |
| `commander` | 14.0.3 | 15.1.0 |
| `fflate` | 0.8.3 | 0.8.4 |
| `jimp` | 1.6.1 | 2.3.1 |
| `@types/node` | 25.9.8 | 26.6.12 |
| `eslint` | 10.11.0 | 10.17.0 |
| `eslint-plugin-sonarjs` | 4.2.2 | 4.2.3 |
| `eslint-plugin-unicorn` | 78.0.0 | 81.0.2 |
| `jscpd` | 5.4.1 | 5.4.3 |
| `prettier` | 3.9.9 | 3.10.3 |
| `tsup` | 8.5.1 | 9.0.0 |
| `typescript` | 5.9.3 | 6.0.3 (not 7, see below) |
| `typescript-eslint` | 8.70.1 | 8.76.0 |
| `vitest` | 4.1.11 | 5.1.2 |
| `node-html-parser` (override) | 6.1.13 | 9.0.22 |

### Decisions
- **TypeScript 7 is blocked.** Its package no longer exports the classic
  compiler API, and `typescript-eslint` 8.x accepts only `typescript <6.1.0`.
  The type-aware lint and the local Sonar check need both, so TypeScript stays
  on 6.0 until `typescript-eslint` supports 7.
- **`node-html-parser` override.** `node-html-markdown` 2.0.0 (latest) still
  pins `node-html-parser ^6`, which pulls the vulnerable `css-select` 5 /
  `css-what` 6. `overrides` raises it to `^9.0.22`. The unit tests for
  HTML-to-Markdown conversion pass unchanged. To undo, drop the override.
- **`eslint-plugin-unicorn` 81** adds findings for `prefer-default-parameters`
  in 4 places. They are fixed in the code, keeping the same null/undefined
  handling.
- **`eslint-plugin-sonarjs` 4.2.3** no longer limits `no-empty-test-file`
  (S2187) to test files. SonarCloud runs it only on test files, and `src/` has
  none, so `eslint.sonar.config.js` turns it off for `src/`
  (docs/sonar-local.md, "Known limits").
- `@napi-rs/keyring` 2 keeps the sync `Entry` API the code uses
  (`getPassword` / `setPassword` / `deletePassword`). With no Secret Service
  available, the CLI still shows the "backend unavailable" message.

## Plan / Tasks
1. `npm update` within ranges; test.
2. One commit per major: tsup, vitest, eslint-plugin-unicorn, @types/node,
   commander, jimp, @napi-rs/keyring, typescript.
3. Raise the `package.json` ranges to the installed versions; add the
   `node-html-parser` override; add `engines.node >=22.12.0`; tsup target node22.
4. Docs: development prerequisites, sonar-local known limits, changelog.
5. `npm test && npm run lint && npm run sonar:local -- --all`, `npm audit`.
