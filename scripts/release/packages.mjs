// The npm packages a release publishes, in dependency order: a package comes after the ones it depends on.
export const PACKAGES = [
  { dir: "protocol", name: "@graftweb/protocol" },
  { dir: "pack", name: "@graftweb/pack" },
  { dir: "app", name: "@graftweb/app" },
  { dir: "app-fs", name: "@graftweb/app-fs" },
  { dir: "sqlite", name: "@graftweb/sqlite" },
  { dir: "host", name: "@graftweb/host" },
  { dir: "host-tauri", name: "@graftweb/host-tauri" },
  { dir: "runtime", name: "@graftweb/runtime" },
  { dir: "react", name: "@graftweb/react" },
  { dir: "vue", name: "@graftweb/vue" },
  { dir: "svelte", name: "@graftweb/svelte" },
  { dir: "devtools", name: "@graftweb/devtools" },
  { dir: "vite-plugin", name: "@graftweb/vite-plugin" },
  { dir: "create", name: "@graftweb/create" },
];

// Version constants in the sources (packages/<file>), set to the release's version before the build. The app SDK
// and the runtime say theirs in the handshake; @graftweb/create writes its own into the projects it creates.
export const VERSION_CONSTANTS = [
  ["protocol/src/index.ts", "export const VERSION"],
  ["pack/src/index.ts", "export const VERSION"],
  ["app/src/index.ts", "export const VERSION"],
  ["app/src/rpc/connect.ts", "export const SDK_VERSION"],
  ["host/src/version.ts", "export const VERSION"],
  ["host/src/runtime/loader.ts", "export const RUNTIME_VERSION"],
  ["runtime/src/index.ts", "export const VERSION"],
  ["runtime/src/version.ts", "export const VERSION"],
  ["create/src/index.ts", "export const VERSION"],
];

// Rust crates released with the npm packages, at the same version (packages/<file>): published to crates.io by
// .github/workflows/crate.yml.
export const CRATES = ["host-tauri/tauri-plugin/Cargo.toml"];
