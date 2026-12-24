import { sha256Hex } from "@graftweb/pack/hash";

/** Content-addressed store of a system storage domain (docs/design/03 §3.3.4); keys are SHA-256 as lowercase hex. */
export interface ContentStore {
  put(data: Blob | Uint8Array | ReadableStream<Uint8Array>, o?: { sha256?: string }): Promise<{ sha256: string; size: number; existed: boolean }>;
  get(sha256: string): Promise<Blob | null>;
  has(keys: string[]): Promise<boolean[]>;
  delete(keys: string[]): Promise<void>;
  getJSON<T>(key: string): Promise<T | null>;
  setJSON(key: string, v: unknown): Promise<void>;
}

async function bytes(data: Blob | Uint8Array | ReadableStream<Uint8Array>): Promise<Uint8Array> {
  if (data instanceof Uint8Array) return data;
  if (data instanceof Blob) return new Uint8Array(await data.arrayBuffer());
  return new Uint8Array(await new Response(data).arrayBuffer());
}

/** A ContentStore in memory: for tests, and until the host's storage provides sys:packages. */
export function memoryContentStore(): ContentStore {
  const blobs = new Map<string, Blob>();
  const json = new Map<string, string>();
  return {
    async put(data, o) {
      const b = await bytes(data);
      const h = await sha256Hex(b);
      if (o?.sha256 && o.sha256.toLowerCase() !== h) throw new Error("content does not match sha256 " + o.sha256);
      const existed = blobs.has(h);
      if (!existed) blobs.set(h, new Blob([b as BlobPart]));
      return { sha256: h, size: b.length, existed };
    },
    async get(h) { return blobs.get(h.toLowerCase()) ?? null; },
    async has(keys) { return keys.map((k) => blobs.has(k.toLowerCase())); },
    async delete(keys) { for (const k of keys) blobs.delete(k.toLowerCase()); },
    async getJSON<T>(key: string) { const v = json.get(key); return v === undefined ? null : (JSON.parse(v) as T); },
    async setJSON(key, v) { if (v === undefined || v === null) json.delete(key); else json.set(key, JSON.stringify(v)); },
  };
}
