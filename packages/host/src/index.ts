export { VERSION } from "./version.js";
export { createHost } from "./create.js";
export { GraftHost } from "./host.js";
export type {
  AppRegistry,
  CreateHostOptions,
  HostContext,
  HostDiagnostics,
  HostLifecycleEvents,
  InstanceDiagnostics,
  InstanceLifecycleEvent,
  LaunchOptions,
  MountOptions,
} from "./host.js";
export { AppInstance } from "./instance.js";
export type { AppRuntimeError, FrameAttributes, InstanceState, InstanceTimings } from "./instance.js";
export type { HostPolicy, SharedStoragePolicy } from "./policy.js";
export type { DynamicRemote, Remote } from "./remote.js";
export { GraftError } from "./deps.js";
export { defineContract, event, isGraftError, method, transfer } from "@graft/protocol";
export type { Contract, GraftErrorCode, ImplOf, RemoteOf, Transfer } from "@graft/protocol";
export type {
  AppId,
  CallOptions,
  EmitOptions,
  EmitResult,
  EventContext,
  ExposeOptions,
  HostEmitOptions,
  InstalledApp,
  InstallOptions,
  InstanceId,
  CallContext,
  PackageSource,
  Source,
  SubscribeOptions,
  Subscription,
  Target,
  ValidationResult,
} from "./deps.js";
// Storage: the backends, what implementing one takes, and the host's view (docs/design/03 §3.3–§3.4).
export { TreeBackend, detectBackend, idbBackend, memoryBackend, webObjectBackend } from "./storage/index.js";
export type {
  BackendFile,
  BackendInfo,
  BackendSpec,
  BaseChange,
  ContentBackend,
  ContentStore,
  ContentWriter,
  DomainAcl,
  DomainInfo,
  DomainStore,
  HostDomain,
  IdbBackendOptions,
  ManifestStorage,
  MemoryBackendOptions,
  Mutation,
  NodeLockHook,
  RandomFile,
  SharedStorageRequest,
  StorageBackend,
  StoragePolicy,
  StorageQuotaPolicy,
  Upload,
} from "./storage/index.js";
export type { HostStorage } from "./deps.js";
