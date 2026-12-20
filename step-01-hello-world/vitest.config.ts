import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";

export default defineConfig({
  plugins: [cloudflareTest({})],
  test: {
    // Run tests in the Cloudflare Workers runtime so they exercise
    // the same environment as the deployed Worker.
  },
});
