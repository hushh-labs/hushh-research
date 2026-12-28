/// <reference types="vitest" />
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import os from "os";
import path from "path";
import { directIconImports } from "./scripts/testing/direct-icon-imports";
import { localOnlyWebTests } from "./scripts/testing/local-only-web-tests.mjs";

function defaultMaxWorkers(): number {
  // Local shells can set CI=true too. Keep local runs bounded to 2 workers.
  if (process.env.GITHUB_ACTIONS !== "true") {
    return 2;
  }
  const cpus = Math.max(1, os.cpus().length);
  const totalMemGiB = os.totalmem() / 1024 ** 3;
  if (totalMemGiB <= 10 || cpus <= 4) {
    return 2;
  }
  if (totalMemGiB >= 20) {
    return Math.min(6, cpus);
  }
  return 2;
}

export default defineConfig({
  plugins: [directIconImports(__dirname), react()],
  test: {
    environment: "jsdom",
    environmentOptions: {
      jsdom: {
        url: "http://localhost/",
      },
    },
    globals: true,
    maxWorkers: defaultMaxWorkers(),
    // The Cloud Build mirror runs the same tests two to five times slower than GitHub.
    testTimeout: process.env.HUSSH_CI_COMPUTE === "cloudbuild" ? 15_000 : 5_000,
    setupFiles: ["./__tests__/setup.ts"],
    include: ["__tests__/**/*.test.{ts,tsx}", "lib/**/__tests__/**/*.test.{ts,tsx}", "components/**/__tests__/**/*.test.{ts,tsx}", "app/**/__tests__/**/*.test.{ts,tsx}", "packages/**/__tests__/**/*.test.{ts,tsx}"],
    exclude: ["node_modules", ".next", ...localOnlyWebTests()],
    coverage: {
      provider: "v8",
      reporter: ["text", "json", "html"],
      exclude: [
        "node_modules/",
        ".next/",
        "**/*.d.ts",
        "**/*.config.*",
        "**/types/**",
      ],
    },
  },
  resolve: {
    alias: {
      "@hushh/morphy": path.resolve(__dirname, "./packages/morphy/src"),
      "@": path.resolve(__dirname, "./"),
      "server-only": path.resolve(__dirname, "./__tests__/mocks/server-only.ts"),
    },
  },
});
