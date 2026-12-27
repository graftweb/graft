# Host router adapters: experiments

Minimal host pages, one per host router, that bind a wildcard sub-route (`/products/**`) through a host
history adapter (`current / navigate / listen / go`, with a `graft` slot in the entry state). The
Playwright suite drives each page as a bound app would (report push / replace, browser back / forward,
host-initiated links, reload, a blocking guard) and checks:

1. the `graft` slot survives in the entry state and comes back on traversal;
2. the adapter tells traverse from push and replace;
3. the page component is not mounted again when the sub-path changes (its iframe stays the same element);
4. Next.js: native `history.pushState` makes no RSC request, and a deep link works after reload;
5. what a host-side blocker / guard does to a traversal.

Each page exposes `window.__lab`: `{ adapter, events, mounts, frames, block }` (see `shared/lab.js`).

| Directory | Host router | Port |
|---|---|---|
| plain | none: History API, and Navigation API | 5101 |
| react-router | react-router 7, declarative (`/decl`) and data router (`/data`) | 5102 |
| vue-router | vue-router 4 | 5104 |
| next | Next.js App Router | 5105 |
| sveltekit | SvelteKit | 5106 |
| angular | Angular Router | 5107 |

Run, from `packages/e2e`:

```sh
node route-binding/host-adapters/build.mjs                                   # once: install and build the framework pages
npx playwright test -c route-binding/host-adapters/playwright.config.ts      # starts the servers
TARGETS=next,sveltekit SERVERS=next,sveltekit npx playwright test -c route-binding/host-adapters/playwright.config.ts
node route-binding/host-adapters/summary.mjs [target]                        # the steps of results/*.json
```

Results so far: RESULTS.md.
