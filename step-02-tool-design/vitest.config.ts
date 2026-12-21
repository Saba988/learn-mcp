import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";

export default defineConfig({
  plugins: [
    cloudflareTest({
      // Load the Worker's KV binding (NOTES) from wrangler.jsonc so tests
      // run against Cloudflare's local KV simulation.
      wrangler: { configPath: "wrangler.jsonc" },
    }),
  ],
  test: {
    // Run tests in the Cloudflare Workers runtime so they exercise
    // the same environment as the deployed Worker.
  },
});
