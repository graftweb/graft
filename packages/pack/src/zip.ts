/** Reading and writing .graft packages: standard ZIP with stored or deflated entries (docs/design/01 §2.1). */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(data: Uint8Array, crc = 0): number {
  let c = ~crc >>> 0;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return ~c >>> 0;
}

export class ZipError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "ZipError";
  }
}

export interface ZipEntry {
  /** Name as stored (relative, "/" separated). */
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  crc: number;
  /** Offset of the local header. */
  offset: number;
}

export interface ZipLimits {
  maxEntries: number;
  maxFileSize: number;
  maxTotalSize: number;
}

const u16 = (d: DataView, o: number) => d.getUint16(o, true);
const u32 = (d: DataView, o: number) => d.getUint32(o, true);
const u64 = (d: DataView, o: number) => {
  const v = d.getBigUint64(o, true);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new ZipError("too-large", "ZIP64 value out of range");
  return Number(v);
};
const utf8 = new TextDecoder("utf-8");

/** The directory of a ZIP archive. Rejects encrypted entries, symbolic links and multi-disk archives. */
export function readZipDirectory(bytes: Uint8Array, limits: ZipLimits): ZipEntry[] {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65535); i--) {
    if (u32(dv, i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new ZipError("not-zip", "not a ZIP archive (no end of central directory)");
  if (u16(dv, eocd + 4) !== 0 || u16(dv, eocd + 6) !== 0) throw new ZipError("multi-disk", "multi-disk archives are not supported");
  let count = u16(dv, eocd + 10);
  let cdSize = u32(dv, eocd + 12);
  let cdOffset = u32(dv, eocd + 16);
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const loc = eocd - 20;
    if (loc < 0 || u32(dv, loc) !== 0x07064b50) throw new ZipError("bad-zip", "ZIP64 locator missing");
    const z64 = u64(dv, loc + 8);
    if (u32(dv, z64) !== 0x06064b50) throw new ZipError("bad-zip", "ZIP64 end of central directory missing");
    count = u64(dv, z64 + 32);
    cdSize = u64(dv, z64 + 40);
    cdOffset = u64(dv, z64 + 48);
  }
  if (count > limits.maxEntries) throw new ZipError("too-many-files", "more than " + limits.maxEntries + " entries");
  if (cdOffset + cdSize > bytes.length) throw new ZipError("bad-zip", "central directory out of range");
  const out: ZipEntry[] = [];
  let p = cdOffset;
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (u32(dv, p) !== 0x02014b50) throw new ZipError("bad-zip", "bad central directory entry");
    const made = u16(dv, p + 4);
    const flags = u16(dv, p + 8);
    const method = u16(dv, p + 10);
    const crc = u32(dv, p + 16);
    let csize = u32(dv, p + 20);
    let usize = u32(dv, p + 24);
    const nlen = u16(dv, p + 28);
    const xlen = u16(dv, p + 30);
    const clen = u16(dv, p + 32);
    const disk = u16(dv, p + 34);
    const ext = u32(dv, p + 38);
    let offset = u32(dv, p + 42);
    const name = utf8.decode(bytes.subarray(p + 46, p + 46 + nlen));
    let x = p + 46 + nlen;
    const xend = x + xlen;
    while (x + 4 <= xend) {
      const id = u16(dv, x);
      const len = u16(dv, x + 2);
      if (id === 0x0001) {
        let q = x + 4;
        if (usize === 0xffffffff) { usize = u64(dv, q); q += 8; }
        if (csize === 0xffffffff) { csize = u64(dv, q); q += 8; }
        if (offset === 0xffffffff) { offset = u64(dv, q); q += 8; }
      }
      x += 4 + len;
    }
    p = xend + clen;
    if (disk !== 0 && disk !== 0xffff) throw new ZipError("multi-disk", "multi-disk archives are not supported");
    if (flags & 1) throw new ZipError("encrypted", name + ": encrypted entries are not supported");
    if (made >> 8 === 3 && ((ext >>> 16) & 0o170000) === 0o120000) throw new ZipError("symlink", name + ": symbolic links are not supported");
    if (name.endsWith("/")) continue;
    if (method !== 0 && method !== 8) throw new ZipError("method", name + ": compression method " + method + " is not supported");
    if (usize > limits.maxFileSize) throw new ZipError("file-too-large", name + ": larger than " + limits.maxFileSize + " bytes");
    total += usize;
    if (total > limits.maxTotalSize) throw new ZipError("package-too-large", "package larger than " + limits.maxTotalSize + " bytes");
    out.push({ name, method, compressedSize: csize, size: usize, crc, offset });
  }
  return out;
}

async function collect(stream: ReadableStream<Uint8Array>, max: number, name: string): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > max) {
      await reader.cancel();
      throw new ZipError("size-mismatch", name + ": inflates beyond its declared size");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

/** An entry's bytes, inflated and checked against its declared size and CRC-32. */
export async function readZipEntry(bytes: Uint8Array, e: ZipEntry): Promise<Uint8Array> {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (u32(dv, e.offset) !== 0x04034b50) throw new ZipError("bad-zip", e.name + ": bad local header");
  const start = e.offset + 30 + u16(dv, e.offset + 26) + u16(dv, e.offset + 28);
  const raw = bytes.subarray(start, start + e.compressedSize);
  if (raw.length !== e.compressedSize) throw new ZipError("bad-zip", e.name + ": truncated");
  let data: Uint8Array;
  if (e.method === 0) data = raw;
  else {
    const src = new Blob([raw as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate-raw") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>);
    data = await collect(src, e.size, e.name);
  }
  if (data.length !== e.size) throw new ZipError("size-mismatch", e.name + ": size does not match the directory");
  if (crc32(data) !== e.crc) throw new ZipError("crc", e.name + ": CRC mismatch");
  return data;
}

export interface ZipInput {
  name: string;
  data: Uint8Array;
}

async function deflate(data: Uint8Array): Promise<Uint8Array> {
  const s = new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream("deflate-raw") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>);
  return collect(s, Number.MAX_SAFE_INTEGER, "");
}

/** A ZIP archive of the given files (UTF-8 names, fixed timestamps so that equal input gives equal bytes). */
export async function writeZip(files: ZipInput[], opts: { compress?: boolean } = {}): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  const DOS_TIME = 0;
  const DOS_DATE = (0 << 9) | (1 << 5) | 1; // 1980-01-01
  for (const f of files) {
    const name = enc.encode(f.name);
    const crc = crc32(f.data);
    let body = f.data;
    let method = 0;
    if (opts.compress !== false && f.data.length > 64) {
      const d = await deflate(f.data);
      if (d.length < f.data.length) { body = d; method = 8; }
    }
    if (offset > 0xfffffffe || body.length > 0xfffffffe) throw new ZipError("too-large", "archives over 4 GiB are not supported");
    const lh = new Uint8Array(30 + name.length);
    const l = new DataView(lh.buffer);
    l.setUint32(0, 0x04034b50, true); l.setUint16(4, 20, true); l.setUint16(6, 0x0800, true); l.setUint16(8, method, true);
    l.setUint16(10, DOS_TIME, true); l.setUint16(12, DOS_DATE, true); l.setUint32(14, crc, true);
    l.setUint32(18, body.length, true); l.setUint32(22, f.data.length, true); l.setUint16(26, name.length, true);
    lh.set(name, 30);
    const ch = new Uint8Array(46 + name.length);
    const c = new DataView(ch.buffer);
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, (3 << 8) | 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true);
    c.setUint16(10, method, true); c.setUint16(12, DOS_TIME, true); c.setUint16(14, DOS_DATE, true); c.setUint32(16, crc, true);
    c.setUint32(20, body.length, true); c.setUint32(24, f.data.length, true); c.setUint16(28, name.length, true);
    c.setUint32(38, (0o100644 << 16) >>> 0, true); c.setUint32(42, offset, true);
    ch.set(name, 46);
    parts.push(lh, body);
    central.push(ch);
    offset += lh.length + body.length;
  }
  const cdSize = central.reduce((n, x) => n + x.length, 0);
  if (files.length > 0xfffe) throw new ZipError("too-many-files", "more than 65534 entries");
  const end = new Uint8Array(22);
  const e = new DataView(end.buffer);
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true);
  e.setUint32(12, cdSize, true); e.setUint32(16, offset, true);
  const all = [...parts, ...central, end];
  const out = new Uint8Array(all.reduce((n, x) => n + x.length, 0));
  let o = 0;
  for (const x of all) { out.set(x, o); o += x.length; }
  return out;
}
