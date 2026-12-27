import { defineConfig, devices } from "@playwright/test";

const port = Number(process.env.PORT ?? 5400);

// The binding core's scenarios (core.spec.ts) against the real host and runtime (core/server.mjs; npm run build first).
export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.ts",
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: { baseURL: "http://localhost:" + port },
  webServer: { command: "node server.mjs", cwd: import.meta.dirname, url: "http://localhost:" + port + "/", reuseExistingServer: !process.env.CI, env: { PORT: String(port) } },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
});
