import { open, type FileHandle } from "node:fs/promises";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";

const decompress = promisify(gunzip);
// Bound both the compressed input and inflated XML independently of the
// raster pixel limit. libvips also limits SVG documents to 10 MiB.
const MAX_BUFFERED_SVG_BYTES = 10 * 1024 * 1024;

export async function readSvgDocument(handle: FileHandle, compressed: boolean): Promise<Buffer | null> {
  const { size } = await handle.stat();
  if (size > MAX_BUFFERED_SVG_BYTES) return null;
  const buffer = Buffer.alloc(size);
  const { bytesRead } = await handle.read(buffer, 0, size, 0);
  if (bytesRead !== size) return null;
  if (!compressed) return buffer;
  if (buffer[0] !== 0x1f || buffer[1] !== 0x8b || buffer[2] !== 8) return null;
  return decompress(buffer, { maxOutputLength: MAX_BUFFERED_SVG_BYTES }).catch(() => null);
}

// libvips' file probe misses SVG roots after long XML comments. Its buffer
// probe sees the whole document, including inflated SVGZ content.
export async function svgDecodeInput(input: string | Buffer): Promise<string | Buffer> {
  if (typeof input !== "string" || !/\.svgz?$/i.test(input)) return input;
  const handle = await open(input, "r");
  try {
    const compressed = /\.svgz$/i.test(input);
    const document = await readSvgDocument(handle, compressed);
    if (compressed && !document) throw new Error("Invalid or oversized compressed SVG");
    return document ?? input;
  } finally {
    await handle.close();
  }
}
