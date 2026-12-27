# Graft guide

Graft lets a web application — the **host** — load complete, sandboxed web applications — **apps** — and talk to them. An app is any static web app (any framework, or none) plus a `graft.json` manifest. To the host it is only data: a package it installs, keeps in its own storage and loads into an iframe on a **runtime origin**. No application server is involved, so an app can be generated, built and published inside the browser, for example by an AI assistant inside the host.

| Read | When you want to |
|---|---|
| [Getting started: host](getting-started-host.md) | embed apps in your web application |
| [Getting started: app](getting-started-app.md) | write an app, with or without a build step |
| [graft.json](manifest.md) | look up a manifest field |
| [Methods and events](methods-and-events.md) | call across the host and apps, typed contracts, awaited and cancelable events |
| [Security model](security.md) | know what an app can and cannot do, and who decides |
| [Storage](storage.md) | keep an app's files, share files between apps |
| [The runtime origin](runtime-origin.md) | deploy where apps run, or use the public one |
| [Operating a runtime origin](runtime-operations.md) | run one in production: checks, deploys and rollbacks, monitoring, Safe Browsing, incidents |
| [When the browser blocks it](runtime-unsupported.md) | check that apps can run, and open them in a tab where the browser blocks frames |
| [Route binding](route-binding.md) | tie an app's routes to the host's URL: back and forward, reloads and deep links |
| [React and `<graft-app>`](react.md) | use the React bindings or the custom element |
| [Vue and Svelte](vue-svelte.md) | use the Vue or Svelte bindings |
| [Apps written by AI](ai-apps.md) | let an assistant generate, check, preview and publish apps |
| [Error codes](errors.md) | look up an error code: what raises it, what to do |

## The pieces

| Term | What |
|---|---|
| Host | The page that embeds apps (`@graftweb/host`). It is the trusted side: it installs packages, creates instances, routes every call and event, and stores the apps' data. |
| App | A web app with a `graft.json`, using `@graftweb/app` to talk to the host. |
| Package | An app's files and manifest: a `.graft` file (a ZIP), a map of files, or a directory. |
| Runtime origin | Where apps run: a static site of its own (`@graftweb/runtime`), one subdomain per app, separate from the host's site. Its service worker serves each app's files from a cache the host fills. |
| Instance | One running copy of an app: an iframe, with a lifecycle (`loading → booting → ready`, `hibernated`, `crashed`, `terminated`). |
| Method, event | What hosts and apps offer each other. The host writes who the caller is; nobody can pretend to be someone else. |
| Storage domain | Where files live in the host's storage: `app:<appId>` (private to the app) or `shared:<name>` (shared between apps the host allows). |

## Packages

| Package | What |
|---|---|
| `@graftweb/host` | `createHost`, the registry, instances, the router, the storage service; `@graftweb/host/element` for `<graft-app>` |
| `@graftweb/app` | `connect` and everything an app does; `@graftweb/app/storage` is loaded on first use |
| `@graftweb/protocol` | errors, contracts (`defineContract`), the manifest's types and JSON Schema |
| `@graftweb/runtime` | the runtime origin's static site; `graft-runtime serve`, one for local development |
| `@graftweb/react` | React bindings (`/host`, `/app`) |
| `@graftweb/vue` | Vue bindings (`/host`, `/app`) |
| `@graftweb/svelte` | Svelte bindings: an action and stores (`/host`, `/app`) |
| `@graftweb/pack` | build and check packages, in the browser or with the `graft` command |
| `@graftweb/vite-plugin` | `graft.json`, a simulated host in development, a `.graft` on build; `graftRuntime()`, a local runtime origin for hosts |
| `@graftweb/create` | `npm create @graftweb` |
| `@graftweb/app-fs` | a `node:fs/promises`-style API over app storage |
| `@graftweb/sqlite` | SQLite (the official sqlite-wasm build) on app storage |
| `@graftweb/host-tauri` | hosts in Tauri: apps served by a custom protocol, one origin per app, storage on disk |
| `@graftweb/devtools` | a debugging panel for host pages: instances, calls, subscriptions, messages, storage, errors |

The design behind all this is in [docs/design](../design/en/README.md) (translated from the [Chinese original](../design/README.md)).
