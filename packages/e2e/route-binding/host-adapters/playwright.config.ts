import { defineConfig, devices } from "@playwright/test";

// The host router pages (one directory each) binding the real test app through the real runtime (graft.mjs). Build
// them first: node build.mjs (and npm run build at the repository root). SERVERS=plain,next starts only some page
// servers (TARGETS=... in targets.mjs picks the tests).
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
  timeout: 120_000,
  workers: 1,
  reporter: [["list"]],
  webServer: [
    { command: "node graft.mjs", cwd: import.meta.dirname, port: 5110, reuseExistingServer: true, timeout: 60_000 },
    ...servers.map((s) => ({ command: s.command, cwd: import.meta.dirname, port: s.port, reuseExistingServer: true, timeout: 120_000 })),
  ],
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
});
