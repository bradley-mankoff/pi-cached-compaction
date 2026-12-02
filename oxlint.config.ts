import cloudflare from "@cloudflare/oxlint-config";
import { defineConfig } from "oxlint";

export default defineConfig({
	extends: [cloudflare],
	env: cloudflare.env,
	ignorePatterns: [
		...cloudflare.ignorePatterns,
		"tools/oxlint/anti-slop/**",
		".beads/**",
		".pi/**",
	],
	jsPlugins: [
		{ name: "anti-slop", specifier: "./tools/oxlint/anti-slop/index.ts" },
	],
	// The preset's nkzw quality/ plugin already enables the other twelve anti-slop rules.
	rules: {
		"anti-slop/no-module-mocking": "error",
		// This project has no schema library and parses settings by hand, so typeof checks belong inside type predicates.
		"anti-slop/no-runtime-typeof": ["error", { allowInTypeGuards: true }],
		"anti-slop/no-shape-in-symbol-names": "error",
		"anti-slop/no-unknown-parameters": "error",
		"anti-slop/require-readable-spacing": "error",
		"anti-slop/require-safety-comment-for-type-assertion": "error",
	},
	overrides: [
		{
			files: ["tests/**"],
			rules: {
				// node:test tracks the promise each test() call returns, so a top-level test(...) is not a lost promise.
				"typescript/no-floating-promises": "off",
				// Test fixtures are partial objects cast to the pi SDK's types on purpose.
				"typescript/no-unsafe-type-assertion": "off",
				// The same casts are deliberate, so they need no SAFETY: note.
				"anti-slop/require-safety-comment-for-type-assertion": "off",
			},
		},
		{
			// media/render-figures.mjs is a script run by hand that reports its progress on the console.
			files: ["media/**"],
			rules: { "eslint/no-console": "off" },
		},
	],
});
