import { serveStorageWorker } from "./serve-worker.js";

// The storage worker: new Worker(new URL("@graftweb/host/storage-worker", import.meta.url), { type: "module" }).
serveStorageWorker(self as unknown as Parameters<typeof serveStorageWorker>[0]);
