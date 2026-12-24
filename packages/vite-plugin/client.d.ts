// Types of the virtual module of graftRuntime(): add "@graftweb/vite-plugin/client" to compilerOptions.types.
declare module "virtual:graft/runtime" {
  /** In development, the runtime origin the dev server serves ("http://{app}.localhost:<port>"); after build, undefined. */
  export const runtimeOrigin: string | undefined;
}
