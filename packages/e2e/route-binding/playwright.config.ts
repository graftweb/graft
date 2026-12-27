import { defineConfig, devices } from "@playwright/test";

const port = Number(process.env.PORT ?? 5100);

// The route binding scenarios against the lab harness (lab/server.mjs). Build the test apps first: node build.mjs.
export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.ts",
  timeout: 120_000,
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  webServer: { command: "node lab/server.mjs", cwd: import.meta.dirname, url: "http://localhost:" + port + "/", reuseExistingServer: !process.env.CI, env: { PORT: String(port) } },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
});
