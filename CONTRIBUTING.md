# Contributing

## Layout

| Path | What |
|---|---|
| `packages/protocol` | `@graft/protocol`: wire messages, manifest types and JSON Schema, error codes, names, contract helpers. No runtime dependencies. |
| `packages/app` | `@graft/app`: the app SDK. |
| `packages/app-fs` | `@graft/app-fs`: a `node:fs/promises`-style subset over app storage. |
| `packages/sqlite` | `@graft/sqlite`: SQLite (the official sqlite-wasm build) on app storage. |
| `packages/host` | `@graft/host`: the host SDK (registry, runtime providers, channels and router, storage service and worker). |
| `packages/pack` | `@graft/pack`: building and checking packages (the host's own import), the `graft` command. |
| `packages/vite-plugin` | `@graft/vite-plugin`: graft.json, the simulated host at `/__graft/dev`, a `.graft` after build. |
| `packages/create-graft-app` | `create-graft-app`: app templates (vanilla, vite-ts). |
| `packages/runtime` | `@graft/runtime`: the runtime origin's static files (loader, service worker, deployment configuration). |
| `packages/react` | `@graft/react`: React bindings, `@graft/react/host` and `@graft/react/app`. |
| `packages/vue` | `@graft/vue`: Vue bindings, `@graft/vue/host` and `@graft/vue/app`. |
| `packages/svelte` | `@graft/svelte`: Svelte bindings (an action, stores), `@graft/svelte/host` and `@graft/svelte/app`. |
| `docs/design` | The design. Implementation follows it; a change of behavior changes the design in the same pull request. |

## Commands

```sh
npm install
npm run build       # every package, protocol first
npm run typecheck   # the whole repository, sources and tests
npm test            # unit tests (vitest)
```

## Conventions

- TypeScript, ES modules, strict mode. Packages that run in apps or the runtime origin have no runtime dependencies.
- Tests live in each package's `test/` directory, named `*.test.ts`. Browser behavior is tested end to end with Playwright in Chromium, Firefox and WebKit.
- Commit messages: `type(scope): summary` (`feat(host): …`, `fix(runtime): …`, `docs(design): …`, `test(app): …`).
- Code, comments and documents describe the code and its reasons; they do not refer to issue trackers, chat threads or people.

## Releases

See [docs/contributing/release.md](docs/contributing/release.md); release notes are in `docs/release-notes/`.
