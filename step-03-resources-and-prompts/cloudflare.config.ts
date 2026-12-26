import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-03",
		compatibilityDate: "2026-12-23",
		entrypoint: "src/index.ts",
		observability: {
			enabled: true,
		},
		env: {
			// Step 03's own KV namespace, created separately from Step 02 so
			// the two steps never share notes data.
			NOTES: bindings.kv({
				id: "4571394f6fa34d09b9d075ea8aabd55f",
			}),
		},
	},
});
