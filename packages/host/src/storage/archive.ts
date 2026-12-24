/**
 * Export and import of a storage domain as a ZIP archive (docs/design/03 §3.3.3, §3.12): the host's backup of app
 * data. Entries are stored, not compressed, and written as they are read, so an export never holds a domain in
 * memory. Layout: the domain's tree under files/ (directories as "files/a/"), and graft-storage.json with each
 * node's type and metadata.
 */
import type { Directory } from "@graftweb/app/storage";
import { crc32 } from "@graftweb/pack";
import { normalizePath, storageError, type DomainId, type NodeInfo } from "@graftweb/protocol";

export const ARCHIVE_FORMAT = "graft-storage";
const INDEX = "graft-storage.json";
const FILES = "files/";

interface ArchiveIndex {
  format: typeof ARCHIVE_FORMAT;
  version: 1;
  domain: DomainId;
  /** type and meta of the nodes that have them, by path. */
  nodes: Record<string, { type?: string; meta?: Record<string, string> }>;
}

export interface ImportResult {
  files: number;
  directories: number;
  /** Nodes that were not in the archive, removed with replace. */
  removed: number;
}

const encoder = new TextEncoder();
const MAX_32 = 0xffffffff;
const MAX_ENTRIES = 0xffff;

function dosTime(ms: number): { time: number; date: number } {
  const d = new Date(ms > 315532800000 ? ms : 315532800000);
  return {
    time: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1),
    date: ((d.getUTCFullYear() - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate(),
  };
}

interface Written {
  name: Uint8Array;
  crc: number;
  size: number;
  offset: number;
  time: number;
  date: number;
  dir: boolean;
}

function localHeader(w: Omit<Written, "crc" | "size">): Uint8Array {
  const b = new Uint8Array(30 + w.name.length);
  const v = new DataView(b.buffer);
  v.setUint32(0, 0x04034b50, true);
  v.setUint16(4, 20, true);
  v.setUint16(6, 0x0808, true); // sizes in a data descriptor; UTF-8 names
  v.setUint16(8, 0, true);
  v.setUint16(10, w.time, true);
  v.setUint16(12, w.date, true);
  v.setUint16(26, w.name.length, true);
  b.set(w.name, 30);
  return b;
}

function descriptor(w: Written): Uint8Array {
  const b = new Uint8Array(16);
  const v = new DataView(b.buffer);
  v.setUint32(0, 0x08074b50, true);
  v.setUint32(4, w.crc, true);
  v.setUint32(8, w.size, true);
  v.setUint32(12, w.size, true);
  return b;
}

function centralDirectory(entries: Written[], at: number): Uint8Array {
  const size = entries.reduce((n, e) => n + 46 + e.name.length, 0);
  const b = new Uint8Array(size + 22);
  const v = new DataView(b.buffer);
  let p = 0;
  for (const e of entries) {
    v.setUint32(p, 0x02014b50, true);
    v.setUint16(p + 4, 20, true);
    v.setUint16(p + 6, 20, true);
    v.setUint16(p + 8, 0x0808, true);
    v.setUint16(p + 12, e.time, true);
    v.setUint16(p + 14, e.date, true);
    v.setUint32(p + 16, e.crc, true);
    v.setUint32(p + 20, e.size, true);
    v.setUint32(p + 24, e.size, true);
    v.setUint16(p + 28, e.name.length, true);
    v.setUint32(p + 38, e.dir ? 0x10 : 0, true);
    v.setUint32(p + 42, e.offset, true);
    b.set(e.name, p + 46);
    p += 46 + e.name.length;
  }
  v.setUint32(p, 0x06054b50, true);
  v.setUint16(p + 8, entries.length, true);
  v.setUint16(p + 10, entries.length, true);
  v.setUint32(p + 12, size, true);
  v.setUint32(p + 16, at, true);
  return b;
}

const tooLarge = (domain: DomainId) =>
  storageError("E_STORAGE_UNSUPPORTED", "the domain is too large to export as one archive (more than 65 535 nodes or 4 GiB)", { domain });

async function* zipDomain(root: Directory): AsyncGenerator<Uint8Array> {
  const entries: Written[] = [];
  const index: ArchiveIndex = { format: ARCHIVE_FORMAT, version: 1, domain: root.domain, nodes: {} };
  let at = 0;
  const begin = (name: string, mtime: number, dir: boolean): [Written, Uint8Array] => {
    if (entries.length >= MAX_ENTRIES) throw tooLarge(root.domain);
    const w: Written = { name: encoder.encode(name), crc: 0, size: 0, offset: at, dir, ...dosTime(mtime) };
    const h = localHeader(w);
    at += h.length;
    return [w, h];
  };
  const end = (w: Written): Uint8Array => {
    entries.push(w);
    const d = descriptor(w);
    at += d.length;
    if (at > MAX_32) throw tooLarge(root.domain);
    return d;
  };
  const note = (info: NodeInfo) => {
    const n: ArchiveIndex["nodes"][string] = {};
    if (info.type !== undefined) n.type = info.type;
    if (info.meta !== undefined && Object.keys(info.meta).length) n.meta = info.meta;
    if (Object.keys(n).length) index.nodes[info.path] = n;
  };

  for await (const e of root.walk()) {
    note(e.info);
    if (e.directory) {
      const [w, h] = begin(FILES + e.info.path + "/", e.info.mtime, true);
      yield h;
      yield end(w);
      continue;
    }
    const [w, h] = begin(FILES + e.info.path, e.info.mtime, false);
    yield h;
    const reader = e.file!.readStream().getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        w.crc = crc32(value, w.crc);
        w.size += value.length;
        at += value.length;
        if (at > MAX_32) throw tooLarge(root.domain);
        yield value;
      }
    } finally {
      reader.releaseLock();
    }
    yield end(w);
  }
  const json = encoder.encode(JSON.stringify(index));
  const [w, h] = begin(INDEX, Date.now(), false);
  yield h;
  w.crc = crc32(json);
  w.size = json.length;
  at += json.length;
  yield json;
  yield end(w);
  yield centralDirectory(entries, at);
}

/** The domain under root as a ZIP stream. Each file is read whole as it is at that moment; the archive is not a snapshot across files. */
export function exportDomain(root: Promise<Directory>): ReadableStream<Uint8Array> {
  let it: AsyncGenerator<Uint8Array> | undefined;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        it ??= zipDomain(await root);
        const { done, value } = await it.next();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      async cancel() {
        await it?.return(undefined);
      },
    },
    { highWaterMark: 0 },
  );
}

// ---- import ----

interface CdEntry {
  name: string;
  method: number;
  crc: number;
  compressedSize: number;
  size: number;
  offset: number;
}

const invalid = (message: string) => storageError("E_STORAGE_INVALID", "not a storage archive: " + message);
const bytesOf = async (b: Blob) => new Uint8Array(await b.arrayBuffer());

async function readDirectory(zip: Blob): Promise<CdEntry[]> {
  const tailStart = Math.max(0, zip.size - 22 - 0xffff);
  const tail = await bytesOf(zip.slice(tailStart));
  const tv = new DataView(tail.buffer);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) if (tv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw invalid("no ZIP end of central directory");
  const count = tv.getUint16(eocd + 10, true);
  const cdSize = tv.getUint32(eocd + 12, true);
  const cdOffset = tv.getUint32(eocd + 16, true);
  if (count === 0xffff || cdSize === MAX_32 || cdOffset === MAX_32) throw invalid("ZIP64 archives are not supported");
  if (cdOffset + cdSize > zip.size) throw invalid("central directory out of range");
  const cd = await bytesOf(zip.slice(cdOffset, cdOffset + cdSize));
  const v = new DataView(cd.buffer);
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  const out: CdEntry[] = [];
  let p = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > cd.length || v.getUint32(p, true) !== 0x02014b50) throw invalid("bad central directory entry");
    const flags = v.getUint16(p + 8, true);
    if (flags & 1) throw invalid("encrypted entries are not supported");
    const n = v.getUint16(p + 28, true);
    const e = { m: v.getUint16(p + 30, true), c: v.getUint16(p + 32, true) };
    let name: string;
    try {
      name = utf8.decode(cd.subarray(p + 46, p + 46 + n));
    } catch {
      throw invalid("an entry name is not UTF-8");
    }
    out.push({
      name,
      method: v.getUint16(p + 10, true),
      crc: v.getUint32(p + 16, true),
      compressedSize: v.getUint32(p + 20, true),
      size: v.getUint32(p + 24, true),
      offset: v.getUint32(p + 42, true),
    });
    p += 46 + n + e.m + e.c;
  }
  return out;
}

/** An entry's bytes, inflated when deflated, checked against its CRC and size as they pass. */
async function entryStream(zip: Blob, e: CdEntry): Promise<ReadableStream<Uint8Array>> {
  const head = await bytesOf(zip.slice(e.offset, e.offset + 30));
  const hv = new DataView(head.buffer);
  if (head.length < 30 || hv.getUint32(0, true) !== 0x04034b50) throw invalid("bad local header of " + e.name);
  const start = e.offset + 30 + hv.getUint16(26, true) + hv.getUint16(28, true);
  if (start + e.compressedSize > zip.size) throw invalid(e.name + " is out of range");
  let data = zip.slice(start, start + e.compressedSize).stream() as ReadableStream<Uint8Array>;
  if (e.method === 8) {
    if (typeof DecompressionStream === "undefined") throw storageError("E_STORAGE_UNSUPPORTED", "this browser cannot inflate deflated entries");
    data = data.pipeThrough(new DecompressionStream("deflate-raw") as unknown as TransformStream<Uint8Array, Uint8Array>);
  } else if (e.method !== 0) {
    throw invalid(e.name + " uses compression method " + e.method);
  }
  let crc = 0;
  let size = 0;
  return data.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.length;
        if (size > e.size) throw invalid(e.name + " is larger than its entry says");
        crc = crc32(chunk, crc);
        controller.enqueue(chunk);
      },
      flush() {
        if (size !== e.size || crc !== e.crc) throw invalid(e.name + " is damaged (size or CRC)");
      },
    }),
  );
}

/**
 * Writes an archive's files into the domain under root, over what is there. With replace, nodes the archive does not
 * have are removed afterwards, so a failure part way leaves the old data rather than less of it. Every file is
 * written whole or not at all; the import as a whole is not atomic.
 */
export async function importDomain(root: Directory, zip: Blob, options: { replace?: boolean } = {}): Promise<ImportResult> {
  const entries = await readDirectory(zip);
  const indexEntry = entries.find((e) => e.name === INDEX);
  if (!indexEntry) throw invalid("no " + INDEX);
  let index: ArchiveIndex;
  try {
    index = JSON.parse(await new Response(await entryStream(zip, indexEntry)).text()) as ArchiveIndex;
  } catch (e) {
    throw (e as { code?: string }).code ? e : invalid(INDEX + " is not JSON");
  }
  if (index?.format !== ARCHIVE_FORMAT || index.version !== 1) throw invalid("unknown format");
  const nodes = index.nodes && typeof index.nodes === "object" ? index.nodes : {};
  const kept = new Set<string>([""]);
  const keep = (path: string) => {
    for (let p = path; p !== "" && !kept.has(p); p = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "") kept.add(p);
  };
  const result: ImportResult = { files: 0, directories: 0, removed: 0 };
  for (const e of entries) {
    if (!e.name.startsWith(FILES) || e.name === FILES) continue;
    const dir = e.name.endsWith("/");
    const path = normalizePath(e.name.slice(FILES.length));
    const node = Object.hasOwn(nodes, path) ? nodes[path] : undefined;
    const meta = node?.meta && typeof node.meta === "object" ? node.meta : undefined;
    keep(path);
    if (dir) {
      await root.dir(path).create({ recursive: true });
      if (meta) await root.dir(path).setMeta(meta);
      result.directories++;
      continue;
    }
    const opts: { createParents: true; sizeHint: number; type?: string; meta?: Record<string, string> } = { createParents: true, sizeHint: e.size };
    if (typeof node?.type === "string") opts.type = node.type;
    if (meta) opts.meta = meta;
    await root.file(path).write(await entryStream(zip, e), opts);
    result.files++;
  }
  if (options.replace) {
    // Depth first: a directory that is not kept goes with everything below it.
    const gone: { path: string; dir: boolean }[] = [];
    for await (const e of root.walk({ filter: (info) => kept.has(info.path) || (gone.push({ path: info.path, dir: info.kind === "directory" }), false) })) void e;
    for (const g of gone) {
      if (g.dir) await root.dir(g.path).delete({ recursive: true });
      else await root.file(g.path).delete();
      result.removed++;
    }
  }
  return result;
}
