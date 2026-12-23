import { defineConfig, devices } from "@playwright/test";

const port = Number(process.env.PORT ?? 4401);

// Benchmarks: opt-in (npm run bench), one worker, long timeouts.
export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.ts",
  timeout: 15 * 60_000,
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: { baseURL: "http://localhost:" + port, viewport: { width: 1600, height: 1200 } },
  webServer: { command: "node server.mjs", cwd: "..", port, reuseExistingServer: false, env: { PORT: String(port) } },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1600, height: 1200 } } },
    { name: "firefox", use: { ...devices["Desktop Firefox"], viewport: { width: 1600, height: 1200 } } },
    { name: "webkit", use: { ...devices["Desktop Safari"], viewport: { width: 1600, height: 1200 } } },
  ],
});
