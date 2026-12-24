/**
 * An estimate of what a message costs to clone (docs/design/02 §7.4): the bytes of the buffers it copies
 * plus two bytes per string character and a few bytes per other value. Buffers in the message's transfer
 * list move instead of being copied and do not count; Blobs are references and do not count either.
 */
export function cloneSizeOver(values: readonly unknown[], transferred: readonly unknown[], limit: number): number | undefined {
  const moved = new Set<unknown>(transferred);
  const seen = new Set<object>();
  const stack: unknown[] = [...values];
  let size = 0;
  while (stack.length) {
    const v = stack.pop();
    if (typeof v === "string") size += 2 * v.length;
    else if (typeof v !== "object" || v === null) size += 8;
    else if (!seen.has(v)) {
      seen.add(v);
      if (v instanceof ArrayBuffer) {
        if (!moved.has(v)) size += v.byteLength;
      } else if (ArrayBuffer.isView(v)) {
        // A view clones its whole buffer, once however many views share it.
        const b = v.buffer;
        if (!moved.has(b) && !seen.has(b)) {
          seen.add(b);
          size += b.byteLength;
        }
      } else if (Array.isArray(v)) {
        size += 8;
        for (const x of v) stack.push(x);
      } else if (v instanceof Map) {
        size += 8;
        for (const [k, x] of v) stack.push(k, x);
      } else if (v instanceof Set) {
        size += 8;
        for (const x of v) stack.push(x);
      } else {
        const proto = Object.getPrototypeOf(v);
        size += 8;
        if (proto === Object.prototype || proto === null) {
          for (const k of Object.keys(v)) {
            size += 2 * k.length;
            stack.push((v as Record<string, unknown>)[k]);
          }
        }
      }
    }
    if (size > limit) return size;
  }
  return undefined;
}
