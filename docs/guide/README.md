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
| [React and `<graft-app>`](react.md) | use the React bindings or the custom element |
| [Vue and Svelte](vue-svelte.md) | use the Vue or Svelte bindings |
| [Apps written by AI](ai-apps.md) | let an assistant generate, check, preview and publish apps |

## The pieces

| Term | What |
|---|---|
| Host | The page that embeds apps (`@graft/host`). It is the trusted side: it installs packages, creates instances, routes every call and event, and stores the apps' data. |
| App | A web app with a `graft.json`, using `@graft/app` to talk to the host. |
| Package | An app's files and manifest: a `.graft` file (a ZIP), a map of files, or a directory. |
| Runtime origin | Where apps run: a static site of its own (`@graft/runtime`), one subdomain per app, separate from the host's site. Its service worker serves each app's files from a cache the host fills. |
| Instance | One running copy of an app: an iframe, with a lifecycle (`loading → booting → ready`, `hibernated`, `crashed`, `terminated`). |
| Method, event | What hosts and apps offer each other. The host writes who the caller is; nobody can pretend to be someone else. |
| Storage domain | Where files live in the host's storage: `app:<appId>` (private to the app) or `shared:<name>` (shared between apps the host allows). |

## Packages

| Package | What |
|---|---|
| `@graft/host` | `createHost`, the registry, instances, the router, the storage service; `@graft/host/element` for `<graft-app>` |
| `@graft/app` | `connect` and everything an app does; `@graft/app/storage` is loaded on first use |
| `@graft/protocol` | errors, contracts (`defineContract`), the manifest's types and JSON Schema |
| `@graft/runtime` | the runtime origin's static site |
| `@graft/react` | React bindings (`/host`, `/app`) |
| `@graft/vue` | Vue bindings (`/host`, `/app`) |
| `@graft/svelte` | Svelte bindings: an action and stores (`/host`, `/app`) |
| `@graft/pack` | build and check packages, in the browser or with the `graft` command |
| `@graft/vite-plugin` | `graft.json`, a simulated host in development, a `.graft` on build |
| `create-graft-app` | `npm create graft-app` |
| `@graft/app-fs` | a `node:fs/promises`-style API over app storage |

The design behind all this is in [docs/design](../design/README.md) (in Chinese).
