/**
 * The host pages under test. prefix: the router's basename. session: sessionStorage the page starts with. blocker: the page has a
 * guard that rb().block switches on. rsc: count the Next.js server requests (none may follow the app's navigations).
 * known: steps that fail in a browser for a reason outside Graft (recorded, not failed).
 */
export const targets = [
  { name: "plain-history", origin: "http://localhost:5101", session: { adapter: "history" } },
  { name: "plain-navigation", origin: "http://localhost:5101", session: { adapter: "navigation" }, blocker: true,
    // WebKit: after a traversal the page cancelled (navigate event preventDefault), the next back skips an entry.
    known: { webkit: ["back after unblock"] } },
  { name: "react-router-declarative", origin: "http://localhost:5102", prefix: "/decl" },
  { name: "react-router-data", origin: "http://localhost:5102", prefix: "/data", blocker: true },
  { name: "react-router-8-data", origin: "http://localhost:5102", prefix: "/data8", blocker: true },
  { name: "vue-router", origin: "http://localhost:5104", blocker: true },
  { name: "next", origin: "http://localhost:5105", rsc: true },
  { name: "sveltekit", origin: "http://localhost:5106", blocker: true },
  { name: "angular", origin: "http://localhost:5107", blocker: true },
];

/** The servers of the host pages (started by playwright.config.ts and webdriver.mjs), and graft.mjs's port. */
export const SERVERS = [
  { name: "plain", command: "node plain/server.mjs 5101", port: 5101 },
  { name: "react-router", command: "npm --prefix react-router run serve", port: 5102 },
  { name: "vue-router", command: "npm --prefix vue-router run serve", port: 5104 },
  { name: "next", command: "npm --prefix next run serve", port: 5105 },
  { name: "sveltekit", command: "npm --prefix sveltekit run serve", port: 5106 },
  { name: "angular", command: "npm --prefix angular run serve", port: 5107 },
];
export const RUNTIME_PORT = 5110;

/** The host pages' origins: the runtime lets them embed the apps. */
export const HOST_ORIGINS = [...new Set(targets.map((t) => t.origin))];
