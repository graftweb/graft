/** The host pages under test. query: added to the first URL. blocker: the page has a guard __lab.block switches on. */
export const targets = [
  { name: "plain-history", origin: "http://localhost:5101", query: "?adapter=history", blocker: false },
  { name: "plain-navigation", origin: "http://localhost:5101", query: "?adapter=navigation", blocker: true },
  { name: "react-router-declarative", origin: "http://localhost:5102", prefix: "/decl", blocker: false },
  { name: "react-router-data", origin: "http://localhost:5102", prefix: "/data", blocker: true },
  { name: "vue-router", origin: "http://localhost:5104", blocker: true },
  { name: "next", origin: "http://localhost:5105", blocker: false, rsc: true },
  { name: "sveltekit", origin: "http://localhost:5106", blocker: true },
  { name: "angular", origin: "http://localhost:5107", query: "?cnr=replace", blocker: true },
  { name: "angular-computed", origin: "http://localhost:5107", query: "?cnr=computed", blocker: true },
];
