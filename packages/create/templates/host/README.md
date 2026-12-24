# {{title}}

A [Graft](https://github.com/graftweb/graft) host: a page that installs apps and runs each in a sandbox of its own.

- `npm run dev`: the host on `http://localhost:5173`. The same dev server is the runtime origin where apps run, `http://{app}.localhost:5173` (`graftRuntime()` in `vite.config.ts`).
- `app/` is the app it installs: `graft.json` (the manifest) and `index.html`. Start an app of your own with `npm create @graftweb my-app`, and install its `.graft`.
- In production, apps run on a runtime origin you pass to `createHost` (`runtime.origin`): the public `https://{app}.graftrun.top` by default, or your own deployment of `@graftweb/runtime`.
