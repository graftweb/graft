import { storageError, toStorageError } from "@graft/protocol";
import type { DomainStore } from "./backend.js";
import { newObjectId } from "./content.js";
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

const HEX = /^[0-9a-f]{64}$/;
const WHOLE_MAX = 32 * 1024 * 1024;

function norm(sha: string): string {
  const s = sha.toLowerCase();
  if (!HEX.test(s)) throw storageError("E_STORAGE_INVALID", `"${sha}" is not a SHA-256 in hex`);
  return s;
}

const blobPath = (sha: string) => `cas/${sha.slice(0, 2)}/${sha}`;

function kvPath(key: string): string {
  const name = encodeURIComponent(key).replace(/\./g, "%2E");
  if (key === "" || name.length > 255) throw storageError("E_STORAGE_INVALID", "a key is 1 to about 200 characters");
  return `kv/${name}`;
}

async function* chunks(data: Blob | Uint8Array | ReadableStream<Uint8Array>): AsyncIterable<Uint8Array> {
  if (data instanceof Uint8Array) {
    yield data;
    return;
  }
  const reader = (data instanceof Blob ? data.stream() : data).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    yield value;
  }
}

const exists = async (p: Promise<unknown>) =>
  p.then(
    () => true,
    (e) => {
      if ((e as { code?: string }).code === "E_STORAGE_NOT_FOUND") return false;
      throw e;
    },
  );

export function contentStore(domain: DomainStore): ContentStore {
  return {
    async put(data, options = {}) {
      const expected = options.sha256 === undefined ? undefined : norm(options.sha256);
      if (expected && (await exists(domain.stat(blobPath(expected))))) {
        if (data instanceof ReadableStream) await data.cancel().catch(() => undefined);
        const size = (await domain.stat(blobPath(expected))).size;
        return { sha256: expected, size, existed: true };
      }
      let sha: string;
      let tmp: string | undefined;
      let size: number;
      const small = data instanceof Uint8Array ? data.length <= WHOLE_MAX : data instanceof Blob && data.size <= WHOLE_MAX;
      if (small) {
        const bytes = data instanceof Uint8Array ? data : new Uint8Array(await (data as Blob).arrayBuffer());
        sha = await sha256Hex(bytes);
        size = bytes.length;
        if (expected && sha !== expected) throw storageError("E_STORAGE_INVALID", `content hash is ${sha}, expected ${expected}`, { mismatch: true });
        if (await exists(domain.stat(blobPath(sha)))) return { sha256: sha, size, existed: true };
        try {
          await domain.write(blobPath(sha), bytes, { createParents: true, ifNoneMatch: "*" });
        } catch (e) {
          if ((e as { code?: string }).code !== "E_STORAGE_EXISTS") throw e;
          return { sha256: sha, size, existed: true };
        }
        return { sha256: sha, size, existed: false };
      }
      tmp = `tmp/${newObjectId()}`;
      const up = await domain.upload(tmp, { createParents: true });
      const h = new Sha256();
      try {
        for await (const c of chunks(data)) {
          h.update(c);
          await up.write(c);
        }
      } catch (e) {
        await up.abort();
        throw toStorageError(e);
      }
      sha = h.digestHex();
      size = up.written;
      if (expected && sha !== expected) {
        await up.abort();
        throw storageError("E_STORAGE_INVALID", `content hash is ${sha}, expected ${expected}`, { mismatch: true });
      }
      await up.commit();
      try {
        await domain.mkdir(`cas/${sha.slice(0, 2)}`, { recursive: true });
        await domain.move(tmp, blobPath(sha));
        return { sha256: sha, size, existed: false };
      } catch (e) {
        await domain.remove(tmp).catch(() => undefined);
        if ((e as { code?: string }).code === "E_STORAGE_EXISTS") return { sha256: sha, size, existed: true };
        throw e;
      }
    },

    async get(sha256) {
      try {
        return await domain.blob(blobPath(norm(sha256)));
      } catch (e) {
        if ((e as { code?: string }).code === "E_STORAGE_NOT_FOUND") return null;
        throw e;
      }
    },

    async has(keys) {
      return Promise.all(keys.map((k) => exists(domain.stat(blobPath(norm(k))))));
    },

    async delete(keys) {
      for (const k of keys) {
        await domain.remove(blobPath(norm(k))).catch((e) => {
          if ((e as { code?: string }).code !== "E_STORAGE_NOT_FOUND") throw e;
        });
      }
    },

    async getJSON<T>(key: string): Promise<T | null> {
      try {
        const { data } = await domain.read(kvPath(key));
        return JSON.parse(new TextDecoder().decode(data)) as T;
      } catch (e) {
        if ((e as { code?: string }).code === "E_STORAGE_NOT_FOUND") return null;
        throw e;
      }
    },

    async setJSON(key, value) {
      const p = kvPath(key);
      if (value === undefined || value === null) {
        await domain.remove(p).catch((e) => {
          if ((e as { code?: string }).code !== "E_STORAGE_NOT_FOUND") throw e;
        });
        return;
      }
      await domain.write(p, new TextEncoder().encode(JSON.stringify(value)), { createParents: true, type: "application/json" });
    },
  };
}
