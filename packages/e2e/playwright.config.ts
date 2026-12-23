import { defineConfig, devices } from "@playwright/test";

const port = Number(process.env.PORT ?? 4400);
// GRAFT_E2E_BASE=https://webpodjs.github.io/graft/ runs the example scenarios against a deployed demo site instead.
const live = process.env.GRAFT_E2E_BASE;

export default defineConfig({
  testDir: "./tests",
  globalSetup: "./global-setup.mjs",
  timeout: 30_000,
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: { baseURL: live ?? "http://localhost:" + port },
  ...(live
    ? { testMatch: ["check.spec.ts", "erp.spec.ts", "examples.spec.ts"] }
    : { webServer: { command: "node server.mjs", port, reuseExistingServer: !process.env.CI, env: { PORT: String(port) } } }),
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    // Playwright's WebKit build on Linux crashes now and then in the examples scenarios (the page's "crash" event,
    // with an app using the host's storage); a retry tells a crash from a failure.
    { name: "webkit", use: { ...devices["Desktop Safari"] }, retries: 1 },
  ],
});
