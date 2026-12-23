import { defineConfig, devices } from "@playwright/test";

const port = Number(process.env.PORT ?? 4400);

export default defineConfig({
  testDir: "./tests",
  globalSetup: "./global-setup.mjs",
  timeout: 30_000,
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: { baseURL: "http://localhost:" + port },
  webServer: { command: "node server.mjs", port, reuseExistingServer: !process.env.CI, env: { PORT: String(port) } },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
});
