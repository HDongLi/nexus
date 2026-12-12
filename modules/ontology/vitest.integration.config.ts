import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["**/*.integration.test.ts"],
    exclude: ["node_modules/**"],
    hookTimeout: 30_000,
    testTimeout: 30_000,
  },
});
