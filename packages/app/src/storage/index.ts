// @graftweb/app/storage: the storage client apps load on first use of app.storage (docs/design/03 §3.5).
export { Directory, File, FileHandle } from "./objects.js";
export type { Entry, FileWriteOptions, StorageContext, WriteData } from "./objects.js";
export type { CallOpts, SessionInit, StorageClient } from "./client.js";
export { StorageSession, createAppStorage } from "./storage.js";
export type { AppStorage, BatchBuilder, LeaseHandle, LockOptions, StorageEndpoint, StorageSessionOptions, WatchSource } from "./storage.js";
