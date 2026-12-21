/**
 * Minimal ISO BMFF (MP4/MOV) header reader for video width, height and
 * duration. Only box headers and the moov bodies (mvhd/tkhd/hdlr) are read —
 * a 25 MB file costs a handful of small reads — so the moov may sit at the
 * front (faststart) or the tail. No npm dependencies and no external
 * processes: machines running GravityPort do not have ffmpeg.
 *
 * Metadata readers return null instead of throwing: WebM (EBML), truncated files,
 * audio-only containers and anything else unreadable simply have no metadata,
 * and callers fall back to capture-supplied values.
 */

import { open } from "node:fs/promises";
import { inflateSync } from "node:zlib";
import type { FileHandle } from "node:fs/promises";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";

export interface VideoMetadata {
  width: number;
  height: number;
  /** Presentation duration in seconds from mvhd; null when absent. */
  durationSeconds: number | null;
}

// The parser requests only headers and short leaf fields. One walk serves
// memory, synchronous maintenance and asynchronous imports. A large mdat or
// sample table costs a seek, even when the entire moov exceeds 64 MiB.
type Region = { offset: number; length: number };
type Walk<T> = Generator<Region, T, Buffer | null>;
type Track = "video" | "audio" | "unknown" | "limit";
type Inspection = {
  track: Track;
  metadata: VideoMetadata | null;
};

const FIXED_POINT_ONE = 65536;
const PAGE_SIZE = 4096;
const MAX_READS = 1024;
const MAX_BOXES = 65_536;
const MAX_COMPRESSED_INDEX_BYTES = 64 * 1024 * 1024;
const LIMIT: Inspection = { track: "limit", metadata: null };

export async function readVideoMetadataFromFile(filePath: string): Promise<VideoMetadata | null> {
  let handle: FileHandle | null = null;
  try {
    handle = await open(filePath, "r");
    return (await inspectMovie(handle)).metadata;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

// Budget positioned reads separately from boxes. Thousands of consecutive
// eight-byte padding atoms occupy just a few pages.
export async function inspectMovie(handle: FileHandle, firstPage: Buffer = Buffer.alloc(0)): Promise<Inspection> {
  const size = (await handle.stat()).size;
  const walk = parseMovie(size);
  let page = firstPage;
  let start = 0;
  let reads = 0;
  let step = walk.next();
  while (!step.done) {
    const { offset, length } = step.value;
    if (offset < start || offset + length > start + page.length) {
      if (++reads > MAX_READS) return LIMIT;
      start = offset;
      page = Buffer.alloc(Math.min(size - start, Math.max(length, PAGE_SIZE)));
      const { bytesRead } = await handle.read(page, 0, page.length, start);
      if (bytesRead < length) return { track: "unknown", metadata: null };
      page = page.subarray(0, bytesRead);
    }
    step = walk.next(page.subarray(offset - start, offset - start + length));
  }
  return step.value;
}

/** In-memory variant with the same parsing rules. Accepts a whole file or just its moov. */
export function readVideoMetadataFromBuffer(bytes: Buffer | Uint8Array): VideoMetadata | null {
  try {
    const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    return inspectSync(buffer.length, (offset, length) => buffer.subarray(offset, offset + length), true).metadata;
  } catch {
    return null;
  }
}

/** Synchronous file variant for store passes that run inside SQLite transactions. */
export function readVideoMetadataFromFileSync(filePath: string): VideoMetadata | null {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    return inspectSync(fstatSync(fd).size, (offset, length) => {
      const buffer = Buffer.alloc(length);
      return readSync(fd!, buffer, 0, length, offset) === length ? buffer : null;
    }).metadata;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Already closed or never opened — nothing to clean up.
      }
    }
  }
}

function inspectSync(
  size: number, read: (offset: number, length: number) => Buffer | null, allowBody = false, allowCompression = true,
): Inspection {
  const walk = parseMovie(size, allowBody, allowCompression);
  let step = walk.next();
  while (!step.done) step = walk.next(read(step.value.offset, step.value.length));
  return step.value;
}

interface ParseContext {
  remaining: number;
  allowCompression: boolean;
  duration: number | null;
  dimensions: { width: number; height: number } | null;
}

function* parseMovie(size: number, allowBody = false, allowCompression = true): Walk<Inspection> {
  const context: ParseContext = {
    remaining: MAX_BOXES, allowCompression, duration: null, dimensions: null,
  };
  const track = yield* walkBoxes(0, size, allowBody ? "buffer" : "root", context);
  return {
    track,
    metadata: context.dimensions ? { ...context.dimensions, durationSeconds: context.duration } : null,
  };
}

function* walkBoxes(
  offset: number, end: number, parent: "root" | "buffer" | "moov" | "trak" | "mdia", context: ParseContext,
): Walk<Track> {
  // Audio is conclusive only if every track was readable and the index
  // ended cleanly. An unknown sibling cannot invalidate a confirmed video.
  const inMovie = parent === "moov" || parent === "buffer";
  let result: Track | null = null;
  let dimensions = null;
  while (offset + 8 <= end) {
    if (--context.remaining < 0) return "limit";
    const header = yield { offset, length: 8 };
    if (!header) return "unknown";
    const type = header.toString("latin1", 4, 8);
    let size = header.readUInt32BE(0);
    let start = offset + 8;
    if (size === 1) {
      if (start + 8 > end) return "unknown";
      const large = yield { offset: start, length: 8 };
      if (!large) return "unknown";
      size = Number(large.readBigUInt64BE());
      start += 8;
    } else if (size === 0) {
      size = end - offset;
    }
    if (!Number.isSafeInteger(size) || size < start - offset || size > end - offset) return "unknown";
    offset += size;
    const length = offset - start;

    let child: Track;
    if ((parent === "root" || parent === "buffer") && type === "moov") {
      child = yield* walkBoxes(start, offset, "moov", context);
    } else if (inMovie && type === "cmov") {
      // Only one expansion per file, including sibling and nested indexes.
      if (!context.allowCompression || !length) return "unknown";
      context.allowCompression = false;
      if (length > MAX_COMPRESSED_INDEX_BYTES) return "limit";
      const compressed = yield { offset: start, length };
      const index = compressed && readCompressedMovie(compressed);
      if (index?.metadata) {
        context.dimensions = index.metadata;
        context.duration = index.metadata.durationSeconds;
      }
      child = index?.track ?? "unknown";
    } else if (inMovie && type === "trak") {
      child = yield* walkBoxes(start, offset, "trak", context);
    } else if (parent === "trak" && type === "mdia") {
      child = yield* walkBoxes(start, offset, "mdia", context);
      if (child === "video") context.dimensions = dimensions;
    } else if (parent === "mdia" && type === "hdlr") {
      if (length < 12) return "unknown";
      const body = yield { offset: start, length: 12 };
      if (!body) return "unknown";
      const handler = body.toString("latin1", 8, 12);
      if (handler === "vide") return "video";
      child = handler === "soun" ? "audio" : "unknown";
    } else {
      if (inMovie && type === "mvhd" && length) {
        const body = yield { offset: start, length: Math.min(32, length) };
        if (body) context.duration = parseMovieHeader(body);
      } else if (parent === "trak" && type === "tkhd" && length) {
        const body = yield { offset: start, length: Math.min(96, length) };
        if (body) dimensions = parseTrackHeader(body);
      }
      continue;
    }
    if (child === "video" || child === "limit") return child;
    if (result !== "unknown") result = child;
  }
  return offset === end && result ? result : "unknown";
}

// QuickTime cmov contains dcom("zlib") followed by cmvd(length, bytes).
// Bound both the input and the actual output, and disallow nested compression.
function readCompressedMovie(bytes: Buffer): Inspection | null {
  if (bytes.length <= 24 || bytes.readUInt32BE(0) !== 12 || bytes.toString("latin1", 4, 12) !== "dcomzlib"
    || bytes.readUInt32BE(12) !== bytes.length - 12 || bytes.toString("latin1", 16, 20) !== "cmvd") return null;
  const size = bytes.readUInt32BE(20);
  if (size > MAX_COMPRESSED_INDEX_BYTES) return LIMIT;
  if (size < 8) return null;
  try {
    const buffer = inflateSync(bytes.subarray(24), { maxOutputLength: size });
    if (buffer.length !== size) return null;
    return inspectSync(size, (offset, length) => buffer.subarray(offset, offset + length), true, false);
  } catch {
    return null;
  }
}

/** mvhd body: version 0 (u32 fields) and version 1 (u64 fields). */
function parseMovieHeader(body: Buffer): number | null {
  const version = body[0];
  if (version === 1) {
    if (body.length < 32) return null;
    const timescale = body.readUInt32BE(20);
    const durationBig = body.readBigUInt64BE(24);
    const duration = durationBig <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(durationBig) : null;
    return durationToSeconds(timescale, duration);
  }
  if (body.length < 20) return null;
  const timescale = body.readUInt32BE(12);
  const duration = body.readUInt32BE(16);
  // 0xFFFFFFFF marks "unknown duration" in version 0 boxes.
  return durationToSeconds(timescale, duration === 0xffffffff ? null : duration);
}

function durationToSeconds(timescale: number, duration: number | null): number | null {
  if (!timescale || duration === null || duration <= 0) return null;
  const seconds = duration / timescale;
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

/** tkhd body: width/height are 16.16 fixed point; a 90°/270° rotation matrix
 * stores the unrotated track size, so portrait phone recordings must swap. */
function parseTrackHeader(body: Buffer): { width: number; height: number } | null {
  const version = body[0];
  const dimensionsStart = version === 1 ? 88 : 76;
  const matrixStart = version === 1 ? 52 : 40;
  if (body.length < dimensionsStart + 8) return null;
  let width = body.readUInt32BE(dimensionsStart) / FIXED_POINT_ONE;
  let height = body.readUInt32BE(dimensionsStart + 4) / FIXED_POINT_ONE;
  const a = body.readInt32BE(matrixStart) / FIXED_POINT_ONE;
  const b = body.readInt32BE(matrixStart + 4) / FIXED_POINT_ONE;
  const c = body.readInt32BE(matrixStart + 12) / FIXED_POINT_ONE;
  const d = body.readInt32BE(matrixStart + 16) / FIXED_POINT_ONE;
  const near = (value: number, target: number) => Math.abs(value - target) < 0.01;
  if (near(a, 0) && near(d, 0) && (near(b, 1) || near(b, -1)) && (near(c, 1) || near(c, -1))) {
    [width, height] = [height, width];
  }
  width = Math.round(width);
  height = Math.round(height);
  return width > 0 && height > 0 ? { width, height } : null;
}
