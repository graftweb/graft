import { defineConfig, devices } from "@playwright/test";
import { chromiumDisabledFeatures } from "./src/browsers.js";

const port = Number(process.env.PORT ?? 4400);

export default defineConfig({
  testDir: "./tests",
  timeout: 30_000,
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: { baseURL: "http://localhost:" + port },
  webServer: { command: "node server.mjs", port, reuseExistingServer: !process.env.CI, env: { PORT: String(port) } },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"], launchOptions: { args: [chromiumDisabledFeatures] } } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    // Playwright's WebKit build on Linux crashes now and then (the page's "crash" event, with an app using the
    // host's storage); a retry tells a crash from a failure.
    { name: "webkit", use: { ...devices["Desktop Safari"] }, retries: 1 },
  ],
});
