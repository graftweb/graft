import { serveStorageWorker } from "../../host/src/storage/worker.js";

serveStorageWorker(self as unknown as Parameters<typeof serveStorageWorker>[0]);
