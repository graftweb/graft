import { defineConfig, devices } from "@playwright/test";

const port = Number(process.env.PORT ?? 4400);

// Playwright launches Chromium with --disable-features=...,ThirdPartyStoragePartitioning,..., so an app frame would
// share its storage across hosts, which no user's Chrome does. Chromium keeps the last --disable-features switch,
// so this one replaces Playwright's: its list without ThirdPartyStoragePartitioning.
const chromiumDisabledFeatures =
  "--disable-features=" +
  [
    "AvoidUnnecessaryBeforeUnloadCheckSync",
    "DestroyProfileOnBrowserClose",
    "HttpsUpgrades",
    "HttpsFirstBalancedModeAutoEnable",
    "LensOverlay",
    "MediaRouter",
    "PaintHolding",
    "SuppressFullscreenFromUnfocusedView",
    "AvoidCorsURLLoaderRestartOnRedirect",
    "OptimizationHints",
    "NetworkTimeServiceQuerying",
    "AimEnabled",
    "PreconnectToSearch",
  ].join(",");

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
