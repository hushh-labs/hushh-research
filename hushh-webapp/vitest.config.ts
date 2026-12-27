/// <reference types="vitest" />
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import path from "path";
import { directIconImports } from "./scripts/testing/direct-icon-imports";

const configuredMaxWorkers = Number.parseInt(
  process.env.HUSHH_WEB_TEST_MAX_WORKERS ?? "",
  10
);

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
    // Local shells can set CI=true too. Reserve the runner default for Actions
    // unless a caller explicitly caps worker concurrency (e.g. parallel CI packs).
    maxWorkers:
      Number.isInteger(configuredMaxWorkers) && configuredMaxWorkers > 0
        ? configuredMaxWorkers
        : process.env.GITHUB_ACTIONS === "true"
          ? undefined
          : 2,
    // The Cloud Build mirror runs the same tests two to five times slower than GitHub.
    testTimeout: process.env.HUSSH_CI_COMPUTE === "cloudbuild" ? 15_000 : 5_000,
    setupFiles: ["./__tests__/setup.ts"],
    include: ["__tests__/**/*.test.{ts,tsx}", "lib/**/__tests__/**/*.test.{ts,tsx}", "components/**/__tests__/**/*.test.{ts,tsx}", "app/**/__tests__/**/*.test.{ts,tsx}", "packages/**/__tests__/**/*.test.{ts,tsx}"],
    exclude: ["node_modules", ".next"],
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
