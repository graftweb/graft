# Contributing

## Layout

| Path | What |
|---|---|
| `packages/protocol` | `@graftweb/protocol`: wire messages, manifest types and JSON Schema, error codes, names, contract helpers. No runtime dependencies. |
| `packages/app` | `@graftweb/app`: the app SDK. |
| `packages/app-fs` | `@graftweb/app-fs`: a `node:fs/promises`-style subset over app storage. |
| `packages/sqlite` | `@graftweb/sqlite`: SQLite (the official sqlite-wasm build) on app storage. |
| `packages/host` | `@graftweb/host`: the host SDK (registry, runtime providers, channels and router, storage service and worker). |
| `packages/pack` | `@graftweb/pack`: building and checking packages (the host's own import), the `graft` command. |
| `packages/vite-plugin` | `@graftweb/vite-plugin`: graft.json, the simulated host at `/__graft/dev`, a `.graft` after build. |
| `packages/create` | `@graftweb/create`: app templates (vanilla, vite-ts). |
| `packages/runtime` | `@graftweb/runtime`: the runtime origin's static files (loader, service worker, deployment configuration). |
| `packages/react` | `@graftweb/react`: React bindings, `@graftweb/react/host` and `@graftweb/react/app`. |
| `packages/vue` | `@graftweb/vue`: Vue bindings, `@graftweb/vue/host` and `@graftweb/vue/app`. |
| `packages/svelte` | `@graftweb/svelte`: Svelte bindings (an action, stores), `@graftweb/svelte/host` and `@graftweb/svelte/app`. |
| `docs/design` | The design. Implementation follows it; a change of behavior changes the design in the same pull request. |

## Commands

```sh
npm install
npm run build       # every package, protocol first
npm run typecheck   # the whole repository, sources and tests
npm test            # unit tests (vitest)
npm run docs        # docs/guide/errors.md from packages/protocol/src/error-info.ts (CI checks it: npm run docs -- --check)
npm run docs:api    # the TypeDoc API reference in dist/api (published on GitHub Pages from release tags)
```

A new error code needs its entry in `packages/protocol/src/error-info.ts` (the build fails without one), then `npm run build && npm run docs`.

## Conventions

- TypeScript, ES modules, strict mode. Packages that run in apps or the runtime origin have no runtime dependencies.
- Tests live in each package's `test/` directory, named `*.test.ts`. Browser behavior is tested end to end with Playwright in Chromium, Firefox and WebKit.
- Commit messages: `type(scope): summary` (`feat(host): …`, `fix(runtime): …`, `docs(design): …`, `test(app): …`).
- Code, comments and documents describe the code and its reasons; they do not refer to issue trackers, chat threads or people.

## Releases

See [docs/contributing/release.md](docs/contributing/release.md); release notes are in `docs/release-notes/`.
