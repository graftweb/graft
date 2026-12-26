# {{title}}

A [Graft](https://github.com/graftweb/graft) app (`{{id}}`) without a build step: everything in `app/` is the package.

- `npm run check`: check `app/` as a host would.
- `npm run pack`: write `{{id}}.graft`, the package a host installs.
- To try it, run it in a host: `npm create @graftweb my-host -- --template host`, put these files in its `app/` (instead of the ones there), and `npm run dev` in it. The host's dev server is also the runtime origin, which serves `/__graft/sdk/app.js`.
