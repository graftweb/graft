import { defineConfig, devices } from "@playwright/test";

const labPort = Number(process.env.LAB_PORT ?? 5100);
const graftPort = Number(process.env.GRAFT_PORT ?? 5300);
const server = (dir: string, port: number) => ({
  command: "node " + dir + "/server.mjs", cwd: import.meta.dirname, url: "http://localhost:" + port + "/", reuseExistingServer: !process.env.CI, env: { PORT: String(port) },
});

// apps.spec.ts: the scenario of every test app against the lab harness (lab/server.mjs), or with RB_HARNESS=graft the
// real host and runtime (graft/server.mjs); build the test apps first (node build.mjs). features.spec.ts: features on
// the real host and runtime. Both need npm run build (the runtime's site).
export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.ts",
  timeout: 120_000,
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  globalSetup: "./setup.ts",
  webServer: [server("lab", labPort), server("graft", graftPort)],
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
});
