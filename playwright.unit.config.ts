import { defineConfig } from "@playwright/test";

/**
 * Pure-logic unit tests for the desktop session store (`src/lib/session*.ts`).
 * No browser and no servers: these run under the Playwright test runner so the
 * project needs no additional test dependency.
 */
export default defineConfig({
  testDir: "./tests/unit",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  reporter: [["list"]],
  timeout: 30_000,
});
