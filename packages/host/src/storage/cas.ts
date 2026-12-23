import { storageError } from "@graftweb/protocol";
import type { Directory } from "@graftweb/app/storage";
import type { DomainStore } from "./backend.js";
import { Sha256, sha256Hex } from "./sha256.js";

/** A content-addressed store in a system domain (docs/design/03 §3.3.4). */
export interface ContentStore {
  /** Stores data under its SHA-256; with `sha256` given, refuses data that does not match. */
  put(data: Blob | Uint8Array | ReadableStream<Uint8Array>, options?: { sha256?: string }): Promise<{ sha256: string; size: number; existed: boolean }>;
  get(sha256: string): Promise<Blob | null>;
  has(keys: string[]): Promise<boolean[]>;
  delete(keys: string[]): Promise<void>;
  getJSON<T>(key: string): Promise<T | null>;
  setJSON(key: string, value: unknown): Promise<void>;
}

/** The file operations a content store needs of its domain. */
export interface CasDomain {
  size(path: string): Promise<number | null>;
  /** Writes unless the file exists; false when it did. */
  create(path: string, data: Uint8Array | Blob): Promise<boolean>;
  replace(path: string, data: Uint8Array, type: string): Promise<void>;
  bytes(path: string): Promise<Uint8Array | null>;
  blob(path: string): Promise<Blob | null>;
  remove(path: string): Promise<void>;
}

const HEX = /^[0-9a-f]{64}$/;
const WHOLE_MAX = 32 * 1024 * 1024;

function norm(sha: string): string {
  const s = typeof sha === "string" ? sha.toLowerCase() : "";
  if (!HEX.test(s)) throw storageError("E_STORAGE_INVALID", `"${sha}" is not a SHA-256 in hex`);
  return s;
}

const blobPath = (sha: string) => `cas/${sha.slice(0, 2)}/${sha}`;

function kvPath(key: string): string {
  const name = encodeURIComponent(key).replace(/\./g, "%2E");
  if (key === "" || name.length > 255) throw storageError("E_STORAGE_INVALID", "a key is 1 to about 200 characters");
  return `kv/${name}`;
}

const missing = (e: unknown) => (e as { code?: string }).code === "E_STORAGE_NOT_FOUND";
const orNull = <T>(p: Promise<T>): Promise<T | null> =>
  p.catch((e) => {
    if (missing(e)) return null;
    throw e;
  });
const exists = (e: unknown) => (e as { code?: string }).code === "E_STORAGE_EXISTS";

export function casOnStore(d: DomainStore): CasDomain {
  return {
    size: (p) => orNull(d.stat(p).then((i) => i.size)),
    create: (p, data) =>
      d.write(p, data, { createParents: true, ifNoneMatch: "*" }).then(
        () => true,
        (e) => {
          if (exists(e)) return false;
          throw e;
        },
      ),
    replace: async (p, data, type) => void (await d.write(p, data, { createParents: true, type })),
    bytes: (p) => orNull(d.read(p).then((r) => r.data)),
    blob: (p) => orNull(d.blob(p)),
    remove: (p) => d.remove(p).then(() => undefined, (e) => (missing(e) ? undefined : Promise.reject(e))),
  };
}

export function casOnDirectory(root: Directory): CasDomain {
  return {
    size: (p) => orNull(root.file(p).stat().then((i) => i.size)),
    create: (p, data) =>
      root
        .file(p)
        .write(data, { createParents: true, ifNoneMatch: "*" })
        .then(
          () => true,
          (e) => {
            if (exists(e)) return false;
            throw e;
          },
        ),
    replace: async (p, data, type) => void (await root.file(p).write(data, { createParents: true, type })),
    bytes: (p) => orNull(root.file(p).bytes()),
    blob: (p) => orNull(root.file(p).blob()),
    remove: (p) => root.file(p).delete().then(() => undefined, (e) => (missing(e) ? undefined : Promise.reject(e))),
  };
}

async function hashBlob(blob: Blob): Promise<string> {
  if (blob.size <= WHOLE_MAX) return sha256Hex(new Uint8Array(await blob.arrayBuffer()));
  const h = new Sha256();
  const reader = blob.stream().getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return h.digestHex();
    h.update(value);
  }
}

export function contentStore(target: DomainStore | CasDomain): ContentStore {
  const d: CasDomain = "create" in target ? target : casOnStore(target);
  return {
    async put(data, options = {}) {
      const expected = options.sha256 === undefined ? undefined : norm(options.sha256);
      if (expected) {
        const size = await d.size(blobPath(expected));
        if (size !== null) {
          if (data instanceof ReadableStream) await data.cancel().catch(() => undefined);
          return { sha256: expected, size, existed: true };
        }
      }
      const body: Uint8Array | Blob = data instanceof ReadableStream ? await new Response(data).blob() : data;
      const sha = body instanceof Uint8Array ? await sha256Hex(body) : await hashBlob(body);
      const size = body instanceof Uint8Array ? body.length : body.size;
      if (expected && sha !== expected) throw storageError("E_STORAGE_INVALID", `content hash is ${sha}, expected ${expected}`, { mismatch: true });
      const created = await d.create(blobPath(sha), body);
      return { sha256: sha, size, existed: !created };
    },
    get: (sha256) => d.blob(blobPath(norm(sha256))),
    has: (keys) => Promise.all(keys.map(async (k) => (await d.size(blobPath(norm(k)))) !== null)),
    async delete(keys) {
      for (const k of keys) await d.remove(blobPath(norm(k)));
    },
    async getJSON<T>(key: string): Promise<T | null> {
      const b = await d.bytes(kvPath(key));
      return b === null ? null : (JSON.parse(new TextDecoder().decode(b)) as T);
    },
    async setJSON(key, value) {
      const p = kvPath(key);
      if (value === undefined || value === null) return d.remove(p);
      await d.replace(p, new TextEncoder().encode(JSON.stringify(value)), "application/json");
    },
  };
}
