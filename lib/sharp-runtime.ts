import { open } from "node:fs/promises";
import sharp from "sharp";

// Windows cannot unlink files that libvips still has open. Keep Sharp's useful
// memory/operation caches, but never let the process retain file descriptors in
// the operation cache after an image task completes. One shared ESM instance is
// exported so every production caller observes the same cache policy.
sharp.cache({ files: 0 });

// libvips' file probe misses SVG roots after long XML comments. Its buffer
// probe sees the whole document. Bound that allocation independently of
// sharp's decoded pixel limit and keep larger files on the normal path.
const MAX_BUFFERED_SVG_BYTES = 10 * 1024 * 1024;

export async function svgDecodeInput(input: string | Buffer): Promise<string | Buffer> {
  if (typeof input !== "string" || !/\.svg$/i.test(input)) return input;
  const handle = await open(input, "r");
  try {
    const { size } = await handle.stat();
    if (size > MAX_BUFFERED_SVG_BYTES) return input;
    const buffer = Buffer.alloc(size);
    const { bytesRead } = await handle.read(buffer, 0, size, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

export default sharp;
