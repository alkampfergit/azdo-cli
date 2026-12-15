# Unreleased

## Dependencies

- All dependencies are updated to their latest releases (#180). This includes new major versions of `commander` (15), `jimp` (2), `@napi-rs/keyring` (2), `vitest` (5), `tsup` (9), `eslint-plugin-unicorn` (81) and `@types/node` (26). TypeScript moves to 6.0. TypeScript 7 is not used yet, because `typescript-eslint` does not support it.
- **Node.js 22.12 or later is now required.** `package.json` declares it in `engines`.
- `node-html-parser` is overridden to 9.x, which clears the 4 moderate `css-what` advisories that `npm audit` reported through `node-html-markdown`.
