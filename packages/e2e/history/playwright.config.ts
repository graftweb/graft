import { defineConfig, devices } from "@playwright/test";
import { chromiumDisabledFeatures } from "../src/browsers.js";

const port = Number(process.env.PORT ?? 4410);

// Observations, not assertions: each test records what the browser did in results/<browser>.jsonl (report.mjs).
export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.ts",
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  globalSetup: "./setup.ts",
  use: { baseURL: "http://localhost:" + port },
  webServer: { command: "node server.mjs", cwd: import.meta.dirname, port, reuseExistingServer: !process.env.CI, env: { PORT: String(port) } },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"], launchOptions: { args: [chromiumDisabledFeatures] } } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
});
