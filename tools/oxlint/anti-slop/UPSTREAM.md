# Vendored anti-slop rules

Source: [dmmulroy/anti-slop](https://github.com/dmmulroy/anti-slop), commit `63dbb09` (`docs: recommend cloudflare/oxlint-config over anti-slop`), MIT licence. The licence text is in `LICENSE` beside this file.

Copied files, with the same relative layout as upstream `src/`, so the imports between them are unchanged:

- `rules/` holds six rule files from upstream `src/rules/`: `no-module-mocking.ts`, `no-runtime-typeof.ts`, `no-shape-in-symbol-names.ts`, `no-unknown-parameters.ts`, `require-readable-spacing.ts`, `require-safety-comment-for-type-assertion.ts`. The other twelve generic rules come from the preset's nkzw quality/ plugin, and the Effect rules are not used in this repo, so neither is copied.
- `shared/` holds the two upstream `src/shared/` helpers those rules import: `scope.ts` and `function-parameters.ts`.
- `vendor/eslint-stylistic/` is copied whole from upstream `src/vendor/eslint-stylistic/`, with its own `LICENSE` and `UPSTREAM.md`. `require-readable-spacing` needs it.
- `index.ts` registers only the six rules above. It is modelled on upstream `src/index.ts`.

The copied rule code is upstream's, with no edits. Upstream's tests are not copied because they need vitest, which this repo does not use.

The repo owns `index.ts` and this file. Upstream code in `rules/`, `shared/` and `vendor/` should be updated only by copying a newer upstream commit and recording it here.
