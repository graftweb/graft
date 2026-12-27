import { defineConfig, devices } from "@playwright/test";

// The host router adapter pages (one directory each), driven as a bound app would drive them. Build them first:
// node build.mjs. SERVERS=plain,next starts only some servers (TARGETS=... in targets.mjs picks the tests).
const servers = [
  { name: "plain", command: "node plain/server.mjs 5101", port: 5101 },
  { name: "react-router", command: "npm --prefix react-router run serve", port: 5102 },
  { name: "vue-router", command: "npm --prefix vue-router run serve", port: 5104 },
  { name: "next", command: "npm --prefix next run serve", port: 5105 },
  { name: "sveltekit", command: "npm --prefix sveltekit run serve", port: 5106 },
  { name: "angular", command: "npm --prefix angular run serve", port: 5107 },
].filter((s) => !process.env.SERVERS || process.env.SERVERS.split(",").includes(s.name));

export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.mjs",
  timeout: 60_000,
  workers: 1,
  reporter: [["list"]],
  webServer: servers.map((s) => ({ command: s.command, cwd: import.meta.dirname, port: s.port, reuseExistingServer: true, timeout: 120_000 })),
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
});
