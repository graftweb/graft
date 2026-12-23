// The npm packages a release publishes, in dependency order: a package comes after the ones it depends on.
export const PACKAGES = [
  { dir: "protocol", name: "@graft/protocol" },
  { dir: "pack", name: "@graft/pack" },
  { dir: "app", name: "@graft/app" },
  { dir: "app-fs", name: "@graft/app-fs" },
  { dir: "sqlite", name: "@graft/sqlite" },
  { dir: "host", name: "@graft/host" },
  { dir: "host-tauri", name: "@graft/host-tauri" },
  { dir: "runtime", name: "@graft/runtime" },
  { dir: "react", name: "@graft/react" },
  { dir: "vue", name: "@graft/vue" },
  { dir: "svelte", name: "@graft/svelte" },
  { dir: "devtools", name: "@graft/devtools" },
  { dir: "vite-plugin", name: "@graft/vite-plugin" },
  { dir: "create-graft-app", name: "create-graft-app" },
];

// Version constants in the sources (packages/<file>), set to the release's version before the build. The app SDK
// and the runtime say theirs in the handshake; create-graft-app writes its own into the projects it creates.
export const VERSION_CONSTANTS = [
  ["protocol/src/index.ts", "export const VERSION"],
  ["pack/src/index.ts", "export const VERSION"],
  ["app/src/index.ts", "export const VERSION"],
  ["app/src/rpc/connect.ts", "export const SDK_VERSION"],
  ["host/src/version.ts", "export const VERSION"],
  ["host/src/runtime/loader.ts", "export const RUNTIME_VERSION"],
  ["runtime/src/index.ts", "export const VERSION"],
  ["runtime/src/version.ts", "export const VERSION"],
  ["create-graft-app/src/index.ts", "export const VERSION"],
];
